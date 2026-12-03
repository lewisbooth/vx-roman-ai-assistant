BEGIN TRY

BEGIN TRAN;

-- CreateSchema
IF NOT EXISTS (SELECT * FROM sys.schemas WHERE name = N'dbo') EXEC sp_executesql N'CREATE SCHEMA [dbo];';

-- CreateTable
CREATE TABLE [dbo].[Session] (
    [id] NVARCHAR(450) NOT NULL,
    [shop] NVARCHAR(255) NOT NULL,
    [state] NVARCHAR(max) NOT NULL,
    [isOnline] BIT NOT NULL CONSTRAINT [Session_isOnline_df] DEFAULT 0,
    [scope] NVARCHAR(max),
    [expires] DATETIME2,
    [accessToken] NVARCHAR(max) NOT NULL,
    [userId] BIGINT,
    [firstName] NVARCHAR(max),
    [lastName] NVARCHAR(max),
    [email] NVARCHAR(max),
    [accountOwner] BIT NOT NULL CONSTRAINT [Session_accountOwner_df] DEFAULT 0,
    [locale] NVARCHAR(max),
    [collaborator] BIT CONSTRAINT [Session_collaborator_df] DEFAULT 0,
    [emailVerified] BIT CONSTRAINT [Session_emailVerified_df] DEFAULT 0,
    [refreshToken] NVARCHAR(max),
    [refreshTokenExpires] DATETIME2,
    CONSTRAINT [Session_pkey] PRIMARY KEY CLUSTERED ([id])
);

-- CreateTable
CREATE TABLE [dbo].[Conversation] (
    [id] NVARCHAR(36) NOT NULL,
    [shop] NVARCHAR(255) NOT NULL,
    [origin] NVARCHAR(max) NOT NULL,
    [credentialHash] NVARCHAR(64) NOT NULL,
    [credentialExpiresAt] DATETIME2 NOT NULL,
    [turnCount] INT NOT NULL CONSTRAINT [Conversation_turnCount_df] DEFAULT 0,
    [nextSequence] INT NOT NULL CONSTRAINT [Conversation_nextSequence_df] DEFAULT 0,
    [revision] INT NOT NULL CONSTRAINT [Conversation_revision_df] DEFAULT 0,
    [status] NVARCHAR(32) NOT NULL CONSTRAINT [Conversation_status_df] DEFAULT 'active',
    [pendingRequestId] NVARCHAR(36),
    [memoJson] NVARCHAR(max) NOT NULL CONSTRAINT [Conversation_memoJson_df] DEFAULT '{}',
    [memoThroughSequence] INT NOT NULL CONSTRAINT [Conversation_memoThroughSequence_df] DEFAULT -1,
    [createdAt] DATETIME2 NOT NULL CONSTRAINT [Conversation_createdAt_df] DEFAULT CURRENT_TIMESTAMP,
    [updatedAt] DATETIME2 NOT NULL,
    [galleryOwnerId] NVARCHAR(36),
    [selectedWindowPhotoId] NVARCHAR(36),
    CONSTRAINT [Conversation_pkey] PRIMARY KEY CLUSTERED ([id]),
    CONSTRAINT [Conversation_credentialHash_key] UNIQUE NONCLUSTERED ([credentialHash])
);

-- CreateTable
CREATE TABLE [dbo].[GalleryOwner] (
    [id] NVARCHAR(36) NOT NULL,
    [shop] NVARCHAR(255) NOT NULL,
    [origin] NVARCHAR(max) NOT NULL,
    [tokenHash] NVARCHAR(64) NOT NULL,
    [createdAt] DATETIME2 NOT NULL CONSTRAINT [GalleryOwner_createdAt_df] DEFAULT CURRENT_TIMESTAMP,
    [lastSeenAt] DATETIME2 NOT NULL CONSTRAINT [GalleryOwner_lastSeenAt_df] DEFAULT CURRENT_TIMESTAMP,
    [revokedAt] DATETIME2,
    CONSTRAINT [GalleryOwner_pkey] PRIMARY KEY CLUSTERED ([id]),
    CONSTRAINT [GalleryOwner_tokenHash_key] UNIQUE NONCLUSTERED ([tokenHash])
);

-- CreateTable
CREATE TABLE [dbo].[WindowPhoto] (
    [id] NVARCHAR(36) NOT NULL,
    [ownerId] NVARCHAR(36) NOT NULL,
    [conversationId] NVARCHAR(36) NOT NULL,
    [requestId] NVARCHAR(36) NOT NULL,
    [requestHash] NVARCHAR(64) NOT NULL,
    [title] NVARCHAR(max) COLLATE Latin1_General_100_CI_AS NOT NULL,
    [revision] INT NOT NULL CONSTRAINT [WindowPhoto_revision_df] DEFAULT 1,
    [assetKey] NVARCHAR(max) NOT NULL,
    [sha256] NVARCHAR(64) NOT NULL,
    [width] INT NOT NULL,
    [height] INT NOT NULL,
    [bytes] INT NOT NULL,
    [cleanup] BIT NOT NULL CONSTRAINT [WindowPhoto_cleanup_df] DEFAULT 1,
    [consentVersion] NVARCHAR(max) NOT NULL,
    [consentAt] DATETIME2 NOT NULL,
    [uploadStatus] NVARCHAR(32) NOT NULL CONSTRAINT [WindowPhoto_uploadStatus_df] DEFAULT 'saving',
    [createdAt] DATETIME2 NOT NULL CONSTRAINT [WindowPhoto_createdAt_df] DEFAULT CURRENT_TIMESTAMP,
    [updatedAt] DATETIME2 NOT NULL,
    [deletedAt] DATETIME2,
    [analysisStatus] NVARCHAR(32),
    [analysisVersion] NVARCHAR(max),
    [analysisQueuedAt] DATETIME2,
    [analysisStartedAt] DATETIME2,
    [analysisCompletedAt] DATETIME2,
    [analysisAttempts] INT NOT NULL CONSTRAINT [WindowPhoto_analysisAttempts_df] DEFAULT 0,
    [analysisUsageId] NVARCHAR(36),
    [analysisJson] NVARCHAR(max),
    CONSTRAINT [WindowPhoto_pkey] PRIMARY KEY CLUSTERED ([id]),
    CONSTRAINT [WindowPhoto_ownerId_requestId_key] UNIQUE NONCLUSTERED ([ownerId],[requestId])
);

-- CreateTable
CREATE TABLE [dbo].[VisualizationJob] (
    [id] NVARCHAR(36) NOT NULL,
    [ownerId] NVARCHAR(36) NOT NULL,
    [windowId] NVARCHAR(36) NOT NULL,
    [conversationId] NVARCHAR(36) NOT NULL,
    [requestId] NVARCHAR(36) NOT NULL,
    [requestHash] NVARCHAR(64) NOT NULL,
    [windowRevision] INT NOT NULL,
    [windowTitle] NVARCHAR(max) NOT NULL,
    [sourceAssetKey] NVARCHAR(max) NOT NULL,
    [productPath] NVARCHAR(255) NOT NULL,
    [productTitle] NVARCHAR(max) NOT NULL,
    [productJson] NVARCHAR(max) NOT NULL CONSTRAINT [VisualizationJob_productJson_df] DEFAULT '{}',
    [referencesJson] NVARCHAR(max) NOT NULL CONSTRAINT [VisualizationJob_referencesJson_df] DEFAULT '[]',
    [cleanup] BIT NOT NULL,
    [targetDescription] NVARCHAR(max),
    [promptVersion] NVARCHAR(max) NOT NULL,
    [status] NVARCHAR(32) NOT NULL CONSTRAINT [VisualizationJob_status_df] DEFAULT 'awaiting_product',
    [width] INT NOT NULL,
    [height] INT NOT NULL,
    [reservedBytes] INT NOT NULL CONSTRAINT [VisualizationJob_reservedBytes_df] DEFAULT 10485760,
    [resultKey] NVARCHAR(max),
    [resultBytes] INT,
    [error] NVARCHAR(max),
    [claimClientId] NVARCHAR(36),
    [claimTokenHash] NVARCHAR(64),
    [claimExpiresAt] DATETIME2,
    [deadlineAt] DATETIME2 NOT NULL,
    [createdAt] DATETIME2 NOT NULL CONSTRAINT [VisualizationJob_createdAt_df] DEFAULT CURRENT_TIMESTAMP,
    [startedAt] DATETIME2,
    [completedAt] DATETIME2,
    [deletedAt] DATETIME2,
    CONSTRAINT [VisualizationJob_pkey] PRIMARY KEY CLUSTERED ([id]),
    CONSTRAINT [VisualizationJob_ownerId_requestId_key] UNIQUE NONCLUSTERED ([ownerId],[requestId])
);

-- CreateTable
CREATE TABLE [dbo].[ImageGenerationAttempt] (
    [id] NVARCHAR(36) NOT NULL,
    [jobId] NVARCHAR(36) NOT NULL,
    [conversationId] NVARCHAR(36) NOT NULL,
    [ordinal] INT NOT NULL,
    [model] NVARCHAR(128) NOT NULL,
    [status] NVARCHAR(32) NOT NULL CONSTRAINT [ImageGenerationAttempt_status_df] DEFAULT 'pending',
    [providerRequestId] NVARCHAR(max),
    [errorCode] NVARCHAR(max),
    [textInputTokens] INT,
    [textCachedInputTokens] INT,
    [imageInputTokens] INT,
    [imageCachedInputTokens] INT,
    [imageOutputTokens] INT,
    [usageValid] BIT NOT NULL CONSTRAINT [ImageGenerationAttempt_usageValid_df] DEFAULT 0,
    [usageJson] NVARCHAR(max),
    [rateSnapshotJson] NVARCHAR(max) NOT NULL,
    [costUsd] FLOAT(53),
    [costEvidence] NVARCHAR(32) NOT NULL CONSTRAINT [ImageGenerationAttempt_costEvidence_df] DEFAULT 'unknown',
    [costReason] NVARCHAR(max),
    [createdAt] DATETIME2 NOT NULL CONSTRAINT [ImageGenerationAttempt_createdAt_df] DEFAULT CURRENT_TIMESTAMP,
    [completedAt] DATETIME2,
    CONSTRAINT [ImageGenerationAttempt_pkey] PRIMARY KEY CLUSTERED ([id]),
    CONSTRAINT [ImageGenerationAttempt_jobId_ordinal_key] UNIQUE NONCLUSTERED ([jobId],[ordinal])
);

-- CreateTable
CREATE TABLE [dbo].[ConversationContext] (
    [conversationId] NVARCHAR(36) NOT NULL,
    [model] NVARCHAR(128) NOT NULL,
    [throughSequence] INT NOT NULL,
    [inputJson] NVARCHAR(max) NOT NULL,
    [updatedAt] DATETIME2 NOT NULL,
    CONSTRAINT [ConversationContext_pkey] PRIMARY KEY CLUSTERED ([conversationId],[model])
);

-- CreateTable
CREATE TABLE [dbo].[ConversationMessage] (
    [id] NVARCHAR(128) NOT NULL,
    [conversationId] NVARCHAR(36) NOT NULL,
    [requestId] NVARCHAR(128) NOT NULL,
    [sequence] INT NOT NULL,
    [role] NVARCHAR(32) NOT NULL,
    [status] NVARCHAR(32) NOT NULL,
    [partsJson] NVARCHAR(max) NOT NULL CONSTRAINT [ConversationMessage_partsJson_df] DEFAULT '[]',
    [error] NVARCHAR(max),
    [model] NVARCHAR(128),
    [serviceTier] NVARCHAR(32),
    [createdAt] DATETIME2 NOT NULL CONSTRAINT [ConversationMessage_createdAt_df] DEFAULT CURRENT_TIMESTAMP,
    [completedAt] DATETIME2,
    CONSTRAINT [ConversationMessage_pkey] PRIMARY KEY CLUSTERED ([id]),
    CONSTRAINT [ConversationMessage_conversationId_requestId_role_key] UNIQUE NONCLUSTERED ([conversationId],[requestId],[role]),
    CONSTRAINT [ConversationMessage_conversationId_sequence_key] UNIQUE NONCLUSTERED ([conversationId],[sequence])
);

-- CreateTable
CREATE TABLE [dbo].[ToolInvocation] (
    [id] NVARCHAR(36) NOT NULL,
    [conversationId] NVARCHAR(36) NOT NULL,
    [assistantId] NVARCHAR(128) NOT NULL,
    [providerCallId] NVARCHAR(400) NOT NULL,
    [name] NVARCHAR(128) NOT NULL,
    [argumentsJson] NVARCHAR(max) NOT NULL,
    [status] NVARCHAR(32) NOT NULL CONSTRAINT [ToolInvocation_status_df] DEFAULT 'pending',
    [claimClientId] NVARCHAR(36),
    [claimTokenHash] NVARCHAR(64),
    [productIdsJson] NVARCHAR(max),
    [resultJson] NVARCHAR(max),
    [confirmedAt] DATETIME2,
    [error] NVARCHAR(max),
    [createdAt] DATETIME2 NOT NULL CONSTRAINT [ToolInvocation_createdAt_df] DEFAULT CURRENT_TIMESTAMP,
    [completedAt] DATETIME2,
    CONSTRAINT [ToolInvocation_pkey] PRIMARY KEY CLUSTERED ([id]),
    CONSTRAINT [ToolInvocation_conversationId_providerCallId_key] UNIQUE NONCLUSTERED ([conversationId],[providerCallId])
);

-- CreateTable
CREATE TABLE [dbo].[MeasurementDraft] (
    [conversationId] NVARCHAR(36) NOT NULL,
    [productPath] NVARCHAR(255) NOT NULL,
    [width] FLOAT(53) NOT NULL,
    [height] FLOAT(53) NOT NULL,
    [unit] NVARCHAR(32) NOT NULL,
    [kind] NVARCHAR(32) NOT NULL,
    [mount] NVARCHAR(32) NOT NULL,
    [updatedAt] DATETIME2 NOT NULL,
    CONSTRAINT [MeasurementDraft_pkey] PRIMARY KEY CLUSTERED ([conversationId],[productPath])
);

-- CreateTable
CREATE TABLE [dbo].[MeasurementWriteReceipt] (
    [conversationId] NVARCHAR(36) NOT NULL,
    [requestId] NVARCHAR(36) NOT NULL,
    [argumentsJson] NVARCHAR(max) NOT NULL,
    [resultJson] NVARCHAR(max) NOT NULL,
    [createdAt] DATETIME2 NOT NULL CONSTRAINT [MeasurementWriteReceipt_createdAt_df] DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT [MeasurementWriteReceipt_pkey] PRIMARY KEY CLUSTERED ([conversationId],[requestId])
);

-- CreateTable
CREATE TABLE [dbo].[VoiceSession] (
    [id] NVARCHAR(36) NOT NULL,
    [closeReason] NVARCHAR(max),
    [conversationId] NVARCHAR(36) NOT NULL,
    [clientId] NVARCHAR(36) NOT NULL,
    [providerId] NVARCHAR(max),
    [model] NVARCHAR(128),
    [usageSeconds] FLOAT(53),
    [usageActiveSeconds] FLOAT(53),
    [usagePausedSeconds] FLOAT(53),
    [status] NVARCHAR(32) NOT NULL CONSTRAINT [VoiceSession_status_df] DEFAULT 'starting',
    [leaseExpiresAt] DATETIME2 NOT NULL,
    [createdAt] DATETIME2 NOT NULL CONSTRAINT [VoiceSession_createdAt_df] DEFAULT CURRENT_TIMESTAMP,
    [closedAt] DATETIME2,
    [error] NVARCHAR(max),
    CONSTRAINT [VoiceSession_pkey] PRIMARY KEY CLUSTERED ([id])
);

-- CreateTable
CREATE TABLE [dbo].[ModelUsage] (
    [id] NVARCHAR(36) NOT NULL,
    [conversationId] NVARCHAR(36) NOT NULL,
    [assistantId] NVARCHAR(128) NOT NULL,
    [model] NVARCHAR(128) NOT NULL,
    [serviceTier] NVARCHAR(32),
    [status] NVARCHAR(32) NOT NULL,
    [inputTokens] INT,
    [cachedInputTokens] INT,
    [cacheWriteInputTokens] INT,
    [outputTokens] INT,
    [reasoningTokens] INT,
    [totalTokens] INT,
    [createdAt] DATETIME2 NOT NULL CONSTRAINT [ModelUsage_createdAt_df] DEFAULT CURRENT_TIMESTAMP,
    [completedAt] DATETIME2,
    CONSTRAINT [ModelUsage_pkey] PRIMARY KEY CLUSTERED ([id])
);

-- CreateTable
CREATE TABLE [dbo].[VoiceTranscript] (
    [id] NVARCHAR(36) NOT NULL,
    [voiceId] NVARCHAR(36) NOT NULL,
    [conversationId] NVARCHAR(36) NOT NULL,
    [providerEventId] NVARCHAR(400) NOT NULL,
    [sequence] INT NOT NULL,
    [role] NVARCHAR(32) NOT NULL,
    [text] NVARCHAR(max) NOT NULL,
    [startMs] FLOAT(53) NOT NULL,
    [endMs] FLOAT(53) NOT NULL,
    [createdAt] DATETIME2 NOT NULL CONSTRAINT [VoiceTranscript_createdAt_df] DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT [VoiceTranscript_pkey] PRIMARY KEY CLUSTERED ([id]),
    CONSTRAINT [VoiceTranscript_voiceId_providerEventId_key] UNIQUE NONCLUSTERED ([voiceId],[providerEventId]),
    CONSTRAINT [VoiceTranscript_conversationId_sequence_key] UNIQUE NONCLUSTERED ([conversationId],[sequence])
);

-- CreateTable
CREATE TABLE [dbo].[ApiIncident] (
    [id] NVARCHAR(36) NOT NULL,
    [kind] NVARCHAR(32) NOT NULL,
    [startedAt] DATETIME2 NOT NULL,
    [startedDayUtc] NVARCHAR(10) NOT NULL,
    [endedAt] DATETIME2,
    CONSTRAINT [ApiIncident_pkey] PRIMARY KEY CLUSTERED ([id])
);

-- CreateTable
CREATE TABLE [dbo].[GuidePdfSource] (
    [urlKey] NVARCHAR(64) NOT NULL,
    [url] NVARCHAR(max) NOT NULL,
    [sha256] NVARCHAR(64) NOT NULL,
    [verifiedAt] DATETIME2 NOT NULL,
    [lastModified] DATETIME2,
    [etag] NVARCHAR(max),
    CONSTRAINT [GuidePdfSource_pkey] PRIMARY KEY CLUSTERED ([urlKey])
);

-- CreateTable
CREATE TABLE [dbo].[GuidePdfSummary] (
    [sha256] NVARCHAR(64) NOT NULL,
    [formatVersion] INT NOT NULL,
    [summaryJson] NVARCHAR(max),
    [model] NVARCHAR(128),
    [summarizedAt] DATETIME2,
    [leaseToken] NVARCHAR(max),
    [leaseExpiresAt] DATETIME2,
    CONSTRAINT [GuidePdfSummary_pkey] PRIMARY KEY CLUSTERED ([sha256],[formatVersion])
);

-- CreateIndex
CREATE NONCLUSTERED INDEX [Conversation_shop_createdAt_idx] ON [dbo].[Conversation]([shop], [createdAt]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [GalleryOwner_shop_createdAt_idx] ON [dbo].[GalleryOwner]([shop], [createdAt]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [WindowPhoto_ownerId_createdAt_id_idx] ON [dbo].[WindowPhoto]([ownerId], [createdAt], [id]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [WindowPhoto_analysisStatus_analysisQueuedAt_idx] ON [dbo].[WindowPhoto]([analysisStatus], [analysisQueuedAt]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [VisualizationJob_ownerId_createdAt_id_idx] ON [dbo].[VisualizationJob]([ownerId], [createdAt], [id]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [VisualizationJob_status_deadlineAt_idx] ON [dbo].[VisualizationJob]([status], [deadlineAt]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [VisualizationJob_conversationId_idx] ON [dbo].[VisualizationJob]([conversationId]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [ImageGenerationAttempt_conversationId_createdAt_idx] ON [dbo].[ImageGenerationAttempt]([conversationId], [createdAt]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [ConversationMessage_conversationId_completedAt_sequence_idx] ON [dbo].[ConversationMessage]([conversationId], [completedAt], [sequence]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [ToolInvocation_conversationId_status_idx] ON [dbo].[ToolInvocation]([conversationId], [status]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [ToolInvocation_conversationId_name_status_idx] ON [dbo].[ToolInvocation]([conversationId], [name], [status]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [VoiceSession_conversationId_status_idx] ON [dbo].[VoiceSession]([conversationId], [status]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [ModelUsage_conversationId_createdAt_idx] ON [dbo].[ModelUsage]([conversationId], [createdAt]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [VoiceTranscript_conversationId_role_sequence_idx] ON [dbo].[VoiceTranscript]([conversationId], [role], [sequence]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [ApiIncident_startedDayUtc_kind_idx] ON [dbo].[ApiIncident]([startedDayUtc], [kind]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [ApiIncident_startedAt_idx] ON [dbo].[ApiIncident]([startedAt]);

-- AddForeignKey
ALTER TABLE [dbo].[Conversation] ADD CONSTRAINT [Conversation_galleryOwnerId_fkey] FOREIGN KEY ([galleryOwnerId]) REFERENCES [dbo].[GalleryOwner]([id]) ON DELETE SET NULL ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[WindowPhoto] ADD CONSTRAINT [WindowPhoto_ownerId_fkey] FOREIGN KEY ([ownerId]) REFERENCES [dbo].[GalleryOwner]([id]) ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[WindowPhoto] ADD CONSTRAINT [WindowPhoto_conversationId_fkey] FOREIGN KEY ([conversationId]) REFERENCES [dbo].[Conversation]([id]) ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[VisualizationJob] ADD CONSTRAINT [VisualizationJob_ownerId_fkey] FOREIGN KEY ([ownerId]) REFERENCES [dbo].[GalleryOwner]([id]) ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[VisualizationJob] ADD CONSTRAINT [VisualizationJob_windowId_fkey] FOREIGN KEY ([windowId]) REFERENCES [dbo].[WindowPhoto]([id]) ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[VisualizationJob] ADD CONSTRAINT [VisualizationJob_conversationId_fkey] FOREIGN KEY ([conversationId]) REFERENCES [dbo].[Conversation]([id]) ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[ImageGenerationAttempt] ADD CONSTRAINT [ImageGenerationAttempt_jobId_fkey] FOREIGN KEY ([jobId]) REFERENCES [dbo].[VisualizationJob]([id]) ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[ImageGenerationAttempt] ADD CONSTRAINT [ImageGenerationAttempt_conversationId_fkey] FOREIGN KEY ([conversationId]) REFERENCES [dbo].[Conversation]([id]) ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[ConversationContext] ADD CONSTRAINT [ConversationContext_conversationId_fkey] FOREIGN KEY ([conversationId]) REFERENCES [dbo].[Conversation]([id]) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[ConversationMessage] ADD CONSTRAINT [ConversationMessage_conversationId_fkey] FOREIGN KEY ([conversationId]) REFERENCES [dbo].[Conversation]([id]) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[ToolInvocation] ADD CONSTRAINT [ToolInvocation_conversationId_fkey] FOREIGN KEY ([conversationId]) REFERENCES [dbo].[Conversation]([id]) ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[ToolInvocation] ADD CONSTRAINT [ToolInvocation_assistantId_fkey] FOREIGN KEY ([assistantId]) REFERENCES [dbo].[ConversationMessage]([id]) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[MeasurementDraft] ADD CONSTRAINT [MeasurementDraft_conversationId_fkey] FOREIGN KEY ([conversationId]) REFERENCES [dbo].[Conversation]([id]) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[MeasurementWriteReceipt] ADD CONSTRAINT [MeasurementWriteReceipt_conversationId_fkey] FOREIGN KEY ([conversationId]) REFERENCES [dbo].[Conversation]([id]) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[VoiceSession] ADD CONSTRAINT [VoiceSession_conversationId_fkey] FOREIGN KEY ([conversationId]) REFERENCES [dbo].[Conversation]([id]) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[ModelUsage] ADD CONSTRAINT [ModelUsage_conversationId_fkey] FOREIGN KEY ([conversationId]) REFERENCES [dbo].[Conversation]([id]) ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[ModelUsage] ADD CONSTRAINT [ModelUsage_assistantId_fkey] FOREIGN KEY ([assistantId]) REFERENCES [dbo].[ConversationMessage]([id]) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[VoiceTranscript] ADD CONSTRAINT [VoiceTranscript_voiceId_fkey] FOREIGN KEY ([voiceId]) REFERENCES [dbo].[VoiceSession]([id]) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE [dbo].[VoiceTranscript] ADD CONSTRAINT [VoiceTranscript_conversationId_fkey] FOREIGN KEY ([conversationId]) REFERENCES [dbo].[Conversation]([id]) ON DELETE NO ACTION ON UPDATE NO ACTION;

-- SQLite's conditional uniqueness had no corresponding Prisma schema syntax.
CREATE TABLE [dbo].[_RomanSqliteImport] (
    [id] INT NOT NULL CONSTRAINT [_RomanSqliteImport_pkey] PRIMARY KEY,
    [importedAt] DATETIME2 NOT NULL CONSTRAINT [_RomanSqliteImport_importedAt_df] DEFAULT SYSUTCDATETIME(),
    CONSTRAINT [_RomanSqliteImport_singleton] CHECK ([id] = 1)
);

CREATE UNIQUE INDEX [VoiceSession_one_active_per_conversation]
ON [dbo].[VoiceSession] ([conversationId])
WHERE [status] IN (N'starting', N'active');

CREATE UNIQUE INDEX [ApiIncident_one_open_idx]
ON [dbo].[ApiIncident] ([endedAt])
WHERE [endedAt] IS NULL;

-- Pending repairs only examine pending assistant rows.
CREATE INDEX [ConversationMessage_pending_by_conversation_idx]
ON [dbo].[ConversationMessage] ([conversationId], [createdAt])
WHERE [status] = N'pending';

COMMIT TRAN;

END TRY
BEGIN CATCH

IF @@TRANCOUNT > 0
BEGIN
    ROLLBACK TRAN;
END;
THROW

END CATCH


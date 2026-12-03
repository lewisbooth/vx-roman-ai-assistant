SET XACT_ABORT ON;
BEGIN TRANSACTION;

ALTER TABLE [dbo].[VoiceSession] ADD [ownerId] NVARCHAR(36) NULL;
CREATE INDEX [VoiceSession_status_leaseExpiresAt_idx] ON [dbo].[VoiceSession]([status], [leaseExpiresAt]);

COMMIT TRANSACTION;

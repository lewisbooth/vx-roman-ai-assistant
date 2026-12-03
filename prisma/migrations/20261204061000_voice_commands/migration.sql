SET XACT_ABORT ON;
BEGIN TRANSACTION;

CREATE TABLE [dbo].[VoiceCommand] (
    [id] BIGINT IDENTITY(1,1) NOT NULL,
    [voiceId] NVARCHAR(36) NOT NULL,
    [kind] NVARCHAR(16) NOT NULL,
    [payload] NVARCHAR(MAX),
    [state] NVARCHAR(12) NOT NULL,
    [expiresAt] DATETIME2 NOT NULL,
    [result] NVARCHAR(MAX),
    [errorStatus] INT,
    CONSTRAINT [VoiceCommand_pkey] PRIMARY KEY CLUSTERED ([id]),
    CONSTRAINT [VoiceCommand_voiceId_fkey] FOREIGN KEY ([voiceId])
        REFERENCES [dbo].[VoiceSession]([id]) ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE INDEX [VoiceCommand_voiceId_state_id_idx] ON [dbo].[VoiceCommand]([voiceId], [state], [id]);
CREATE INDEX [VoiceCommand_expiresAt_idx] ON [dbo].[VoiceCommand]([expiresAt]);

COMMIT TRANSACTION;

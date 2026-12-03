ALTER TABLE [dbo].[ApiIncident] ADD
    [probeAfter] DATETIME2 NULL,
    [probeToken] NVARCHAR(36) NULL,
    [probeFailures] INT NOT NULL CONSTRAINT [ApiIncident_probeFailures_df] DEFAULT 0;

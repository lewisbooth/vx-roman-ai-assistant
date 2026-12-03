BEGIN TRY
BEGIN TRAN;

ALTER TABLE [dbo].[WindowPhoto] ADD
    [uploadLeaseExpiresAt] DATETIME2 NULL,
    [analysisLeaseExpiresAt] DATETIME2 NULL;

-- In-flight legacy saves and analyses get a bounded drain window. Use a
-- separate compilation batch for statements referencing the new columns.
EXEC(N'UPDATE [dbo].[WindowPhoto]
       SET [uploadLeaseExpiresAt] = DATEADD(minute, 2, SYSUTCDATETIME())
       WHERE [uploadStatus] = N''saving'';');
EXEC(N'UPDATE [dbo].[WindowPhoto]
       SET [analysisLeaseExpiresAt] = DATEADD(minute, 2, SYSUTCDATETIME())
       WHERE [analysisStatus] = N''analyzing'';');
CREATE NONCLUSTERED INDEX [WindowPhoto_uploadStatus_uploadLeaseExpiresAt_idx]
    ON [dbo].[WindowPhoto]([uploadStatus], [uploadLeaseExpiresAt]);
CREATE NONCLUSTERED INDEX [WindowPhoto_analysisLeaseExpiresAt_idx]
    ON [dbo].[WindowPhoto]([analysisLeaseExpiresAt]);

COMMIT TRAN;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRAN;
    THROW;
END CATCH

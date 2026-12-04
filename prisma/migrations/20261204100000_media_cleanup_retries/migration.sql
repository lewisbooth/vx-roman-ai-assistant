BEGIN TRY
    BEGIN TRAN;

    ALTER TABLE [dbo].[WindowPhoto] ADD [mediaCleanupAfter] DATETIME2;
    ALTER TABLE [dbo].[VisualizationJob] ADD [mediaCleanupAfter] DATETIME2;

    COMMIT TRAN;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRAN;
    THROW;
END CATCH;

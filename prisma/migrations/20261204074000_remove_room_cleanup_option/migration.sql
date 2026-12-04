BEGIN TRY
    BEGIN TRANSACTION;

    ALTER TABLE [dbo].[WindowPhoto] DROP CONSTRAINT [WindowPhoto_cleanup_df];
    ALTER TABLE [dbo].[WindowPhoto] DROP COLUMN [cleanup];
    ALTER TABLE [dbo].[VisualizationJob] DROP COLUMN [cleanup];

    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

ALTER TABLE [dbo].[ToolInvocation] ADD [catalogSourceVerified] BIT NOT NULL
    CONSTRAINT [ToolInvocation_catalogSourceVerified_df] DEFAULT 0;

CREATE TABLE [dbo].[CustomerContentRetentionRetry] (
    [kind] NVARCHAR(16) NOT NULL,
    [recordId] NVARCHAR(36) NOT NULL,
    [retryAfter] DATETIME2 NOT NULL,
    CONSTRAINT [CustomerContentRetentionRetry_pkey] PRIMARY KEY ([kind], [recordId])
);

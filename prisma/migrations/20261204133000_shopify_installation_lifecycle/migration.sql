CREATE TABLE [dbo].[ShopifyInstallationState] (
    [shop] NVARCHAR(255) NOT NULL,
    [authorizedAt] DATETIME2,
    [uninstalledAt] DATETIME2,
    [uninstallId] NVARCHAR(128),
    [scopeUpdatedAt] DATETIME2,
    [scopeEventId] NVARCHAR(128),
    [scope] NVARCHAR(MAX),
    CONSTRAINT [ShopifyInstallationState_pkey] PRIMARY KEY CLUSTERED ([shop])
);

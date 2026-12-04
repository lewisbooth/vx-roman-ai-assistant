CREATE TABLE [dbo].[ProviderSpendReservation] (
    [id] NVARCHAR(36) NOT NULL CONSTRAINT [ProviderSpendReservation_pkey] PRIMARY KEY,
    [kind] NVARCHAR(16) NOT NULL,
    [conversationId] NVARCHAR(36) NULL,
    [sessionId] NVARCHAR(36) NULL,
    [reservedUsd] DECIMAL(19,9) NOT NULL,
    [chargedUsd] DECIMAL(19,9) NULL,
    [createdAt] DATETIME2 NOT NULL,
    [windowEndsAt] DATETIME2 NOT NULL,
    CONSTRAINT [ProviderSpendReservation_kind_check]
        CHECK ([kind] IN (N'model', N'image', N'voice', N'probe')),
    CONSTRAINT [ProviderSpendReservation_amount_check]
        CHECK ([reservedUsd] > 0 AND ([chargedUsd] IS NULL OR [chargedUsd] >= 0))
);
CREATE INDEX [ProviderSpendReservation_windowEndsAt_idx] ON [dbo].[ProviderSpendReservation] ([windowEndsAt]);
CREATE INDEX [ProviderSpendReservation_sessionId_idx] ON [dbo].[ProviderSpendReservation] ([sessionId]);
CREATE INDEX [ProviderSpendReservation_conversationId_idx] ON [dbo].[ProviderSpendReservation] ([conversationId]);

ALTER TABLE [dbo].[RomanQuotaSettings]
    ADD [providerSpendCutoverAt] DATETIME2 NOT NULL
        CONSTRAINT [RomanQuotaSettings_providerSpendCutoverAt_df] DEFAULT (SYSUTCDATETIME()),
        [providerSpendSeededAt] DATETIME2 NULL;

ALTER TABLE [dbo].[ProviderSpendReservation]
    DROP CONSTRAINT [ProviderSpendReservation_kind_check], [ProviderSpendReservation_amount_check];

ALTER TABLE [dbo].[ProviderSpendReservation]
    ADD CONSTRAINT [ProviderSpendReservation_kind_check]
            CHECK ([kind] IN (N'model', N'image', N'voice', N'probe', N'text')),
        -- Historical receipts with unknown prices remain visible without inventing spend.
        CONSTRAINT [ProviderSpendReservation_amount_check]
            CHECK ([reservedUsd] >= 0 AND ([chargedUsd] IS NULL OR [chargedUsd] >= 0));

-- Keep rolling and shopper admission scans on the compact, priced ledger.
CREATE INDEX [ProviderSpendReservation_windowEndsAt_idx] ON [dbo].[ProviderSpendReservation] ([windowEndsAt])
    INCLUDE ([createdAt], [reservedUsd], [chargedUsd]) WITH (DROP_EXISTING = ON);
CREATE INDEX [ProviderSpendReservation_sessionId_idx] ON [dbo].[ProviderSpendReservation] ([sessionId], [createdAt])
    INCLUDE ([windowEndsAt], [reservedUsd], [chargedUsd]) WITH (DROP_EXISTING = ON);
CREATE INDEX [ProviderSpendReservation_conversationId_idx] ON [dbo].[ProviderSpendReservation] ([conversationId], [createdAt])
    INCLUDE ([windowEndsAt], [reservedUsd], [chargedUsd]) WITH (DROP_EXISTING = ON);

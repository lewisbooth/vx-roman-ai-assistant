-- Bound legacy ended-chat access without extending any existing credential.
UPDATE [dbo].[Conversation]
SET [credentialExpiresAt] = DATEADD(minute, 15, [updatedAt])
WHERE [status] = N'ended' AND [credentialExpiresAt] > DATEADD(minute, 15, [updatedAt]);

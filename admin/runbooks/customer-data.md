# Customer data and recovery

## What Roman keeps

| Record | Current lifetime and access |
| --- | --- |
| Conversation | Messages, private notes, model context, measurement drafts, tool payloads and captions use the conversation's start time to determine expiry. Roman keeps activity metadata and provider usage records. Roman stores no voice audio. End Chat closes the conversation and leaves a 15-minute read-only grace period at most. |
| Gallery | The shop and exact storefront origin scope the browser's Gallery credential. It expires one retention period after issue. The shopper can also forget access on a shared device. SQL holds its hash, consent, titles, observations, jobs and accounting metadata. The private Blob container holds normalized originals and generated JPEGs. Originals age from upload. Previews age from creation and expire no later than their original. |
| Quota profile | A separate shop- and origin-scoped browser profile links usage sessions and conversations for quota enforcement. Records include a credential hash and session activity times. Gallery revocation targets Gallery and linked chat access. Inventory the profile and its other conversations separately for a full erasure. |
| Deleted media | Individual upload deletion hides the upload and clears its stored analysis. Active jobs may still finish, and surviving previews keep the original for Before/After. Verified Gallery erasure hides all existing uploads and previews, clears their stored photo analysis, and prevents those jobs from publishing. Cleanup deletes eligible original and preview blobs and retries failures without blocking later items. Metadata and usage records are retained. |
| Installations | A verified uninstall revokes shopper access to chats and Galleries from that installation. Reinstall can restore the same merchant's access to retained metadata, accounting and customer content still within its lifetime. |
| Processors and copies | Model inputs can include chat, captions, photos and product references. Account-specific provider settings, support exports, logs, SQL backups, Blob versions, snapshots and soft-deleted objects have separate controls. A change to the primary database cannot erase those copies. |

Set `ROMAN_CUSTOMER_CONTENT_RETENTION_DAYS` in the backend environment for customer content in primary SQL and private Blob Storage. It accepts positive whole days and defaults to 90 when unset. Use the same value on every backend replica. A shorter setting also applies to existing content and can make it eligible for immediate erasure on the next sweep.

Before production, the merchant privacy owner records the purpose, retention period, deletion deadline, export roles and any required accounting fields for each row. The hosting owner records locations, backup expiry, restore objectives and access review. The provider account owner confirms the contracted settings and deletion process. Keep these decisions with the environment's controlled operating records.

## Verify the retention sweep

The cutoff uses UTC and includes records exactly the configured number of days old. A conversation's clock starts at creation, so later entries in the same chat can expire earlier. Shoppers cannot continue expired chats. Merchant inspection continues to show activity and accounting for expired chats. New text composed in a newer conversation follows that conversation's clock. Gallery titles, room observations, preview instructions and files use their media lifetime. The original photo's lifetime limits dependent previews so generating a new preview never keeps an old photo available.

On startup and during normal serving, each replica can run a bounded SQL pass. Ordinary reads exclude expired content at the cutoff, independent of the sweep's progress. The Gallery worker then removes the current JPEGs and their snapshots, retrying failures. The system retains identifiers, timestamps, shop, outcomes, dimensions and usage, including the minimum receipt marker required for cart totals. It removes transcript content, encrypted model checkpoints, measurement drafts, private room observations and customer-supplied text behind the retained records.

Each replica logs `retention_oldest_overdue_seconds` at startup and every five minutes. Its `chat`, `photo` and `preview` fields report seconds past the configured cutoff for the oldest pending SQL content, including deferred items. A null value means that kind has cleared its backlog. Previews include the age of their source. Check Gallery tombstones separately for source bytes or preview result keys still awaiting Blob removal.

The sweep reserves each bounded batch in SQL before scrubbing individual records. A failed record, an active writer, or a stopped replica leaves a two-minute retry time. Other eligible items continue. A `retention_items_deferred` warning gives the kind and failure count. A `retention_batch_unavailable` warning identifies a kind whose batch could not be claimed. Investigate repeated warnings, missing age reports or a growing oldest-overdue age. Use the retry times in `dbo.CustomerContentRetentionRetry` to trace an affected item in the protected operator session.

Before promotion, run the customer retention test with disposable SQL and Blob resources. Verify the app and published media routes with synthetic overdue and current records.

Configure backup, version, storage soft-delete, telemetry and provider retention separately. For files Roman controls, use the same retention policy and plan required exceptions with the data owner. Validate the restored SQL and Blob pair while disconnected, then process overdue content and reapply approved erasures before admitting traffic. This also covers backups made before the retention migration.

## Revoke a Gallery on a shared device

Use this support operation when the merchant has verified the requester and identified the exact Gallery. A browser may serve several people and a shopper may have used several browsers. Confirm the scope with the merchant using the authenticated conversation and Gallery link. A display name, image title or email alone cannot establish ownership. Keep bearers and connection strings out of tickets and command arguments.

1. Ask the shopper to end the current chat and close Roman tabs. For an urgent revocation with active work, drain the affected workload before confirming completion. A credential change applies to subsequent authorization checks. A browser may already hold displayed images or an established voice connection.
2. Set `ROMAN_OPERATOR_DATABASE_URL` in a restricted operator session from the target environment's secret store. Check the database and permanent shop against the case. Run the read-only preview from the repository root. The command returns the number of linked chats and current revocation state.

   ```sh
   node admin/operations/revoke-gallery-access.mjs <permanent-shop.myshopify.com> <gallery-owner-uuid>
   ```

3. For the confirmed owner, repeat the same command with `--revoke`. It marks that Gallery revoked and invalidates its linked chat credentials in one SQL transaction. Retry is safe. Repeat the preview to confirm `revoked: true`. Test with a synthetic bearer during rehearsals. On the affected storefront/browser profile, remove the `roman-gallery-v1` local-storage entry and the `roman:conversation` session-storage entry in each open tab, then reload. New shoppers can start a fresh Gallery.
4. Record the outcome against the case. This action retains records for merchant access and any separately approved erasure. Deleting a browser's local credential alone cannot invalidate a copy held elsewhere.

## Erase uploaded media from a verified Gallery

1. Have the merchant privacy owner verify the requester and the exact shop and Gallery. Use the authenticated conversation and its Gallery link. If a requester used several browser Galleries, establish each separately. Keep the approved scope in the restricted case record.
2. Open the linked conversation in the merchant admin. Under **Gallery media removal**, select **Review Gallery media** and check the scope. Select **Delete all Gallery media** to confirm. The operation covers uploads and previews in the verified Gallery, including its other conversations and originals still used by surviving comparisons. It clears stored photo analysis and prevents active jobs from publishing. Metadata and usage records remain available for accounting and support.
3. Confirmation revokes that Gallery credential and prevents pending requests from saving into the erased Gallery. The admin reports how many uploads or previews still await physical deletion or in-flight settlement. Review the Gallery again after asynchronous cleanup until both counts reach zero. Check that unrelated Galleries still work and that usage totals remain. To open a fresh Gallery, end the current chat and reload the storefront. Roman discards the revoked Gallery credential on restore. Saving the next upload creates a new Gallery.
4. Track copies in exports, backups, provider systems and storage retention until their separate expiry or agreed purge. Reapply approved erasures before serving restored data. If the request also covers conversation messages, captions or other data outside Gallery, record that scope separately and agree the handling with the data owner.

## Rehearse a paired restore

1. The service owner records the target recovery point and time, backup set identifiers, and expected fixture counts. Include a visible upload and a completed preview whose source has been deleted from Your Uploads. Capture SQL and Blob recovery points after writers have drained for a consistent rehearsal. For independently timed backups, record both points and reconcile the gap.
2. Restore the pair to an isolated database and a uniquely named private container. Keep all app processes, maintenance, public traffic and provider calls disconnected. Use a database identity with SELECT access and a container-scoped Blob reader for the verifier. Supply the explicit restore settings below in the operator environment.

   | Variable | Value |
   | --- | --- |
   | `ROMAN_RESTORE_DATABASE_URL` | Read-only SQL connection to the restored database |
   | `ROMAN_RESTORE_DATABASE_NAME` | Expected database name, checked against SQL's actual current database |
   | `ROMAN_RESTORE_BLOB_CONTAINER` | Dedicated restore container, distinct from the app container |
   | `ROMAN_RESTORE_BLOB_SERVICE_URL` | HTTPS endpoint for the restored Azure storage account |
   | `ROMAN_RESTORE_AZURE_CLIENT_ID` | Optional user-assigned managed identity for the Blob reader |
   | `ROMAN_RESTORE_BLOB_CONNECTION_STRING` | Alternative to the service URL for a private local emulator drill |

3. With the dependencies and generated Prisma client for the restored schema installed, run `node admin/operations/verify-restored-media.mjs`. It checks the private container, SQL keys, ownership of source references, lengths, original SHA-256 and stored Blob MD5 when present. Roman stores no independent SQL hash for generated previews. The report counts visible uploads, retained originals, completed previews and verified blobs. Its capped diagnostic samples contain fingerprints only.
4. Exit 0 means the selected database and container reconciled. Compare counts with the backup inventory to catch a wrong or empty pair. Exit 1 identifies data discrepancies. An unexpected blob can be pending cleanup or a write interrupted between SQL and Blob commits. Investigate the recovery points before promoting or deleting anything. Exit 2 means configuration, authorization or I/O prevented a complete check. Fix the cause and rerun.
5. Reapply approved erasures. Using isolated credentials and synthetic fixtures, open an authenticated merchant transcript, upload and both sides of the comparison. Confirm another shop cannot retrieve the same media. Record both recovery points, actual elapsed time, counts, exit status, application/schema revision and authenticated read results. Restrict access to the rehearsal data and retire the restored copies under the approved retention policy.

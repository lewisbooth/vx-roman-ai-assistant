# Customer data and recovery

## What Roman keeps

| Record | Current lifetime and access |
| --- | --- |
| Conversation | SQL holds messages, private notes and compacted context, measurements, tool arguments and receipts. Voice sessions hold captions and usage. Roman stores no voice audio. End Chat closes the conversation. Credential expiry limits shopper access. Both leave the underlying records available to the shop's authenticated merchant. |
| Gallery | The shop and exact storefront origin scope the browser's persistent Gallery credential. SQL holds its hash, upload consent, titles, observations, job and accounting metadata. The private Blob container holds normalized originals and generated JPEGs. Closing Roman, ending a chat and clearing browser storage leave these server records in place. |
| Quota profile | A separate shop- and origin-scoped browser profile links usage sessions and conversations for quota enforcement. Records include a credential hash and session activity times. Gallery revocation targets Gallery and linked chat access. Inventory the profile and its other conversations separately for a full erasure. |
| Deleted media | Individual upload deletion hides the upload and clears its stored analysis. Active jobs may still finish, and surviving previews keep the original for Before/After. Verified Gallery erasure hides all existing uploads and previews, clears their stored photo analysis, and prevents those jobs from publishing. Cleanup deletes eligible original and preview blobs and retries failures without blocking later items. Metadata and usage records are retained. |
| Installations | Uninstall removes Shopify sessions. A reinstall can make old records available again to the same merchant and to a browser with a valid Gallery credential. A revoked Gallery stays revoked across reinstall. |
| Processors and copies | Model inputs can include chat, captions, photos and product references. Account-specific provider settings, support exports, logs, SQL backups, Blob versions, snapshots and soft-deleted objects have separate controls. A change to the primary database cannot erase those copies. |

Before production, the merchant privacy owner records the purpose, retention period, deletion deadline, export roles and any required accounting fields for each row. The hosting owner records locations, backup expiry, restore objectives and access review. The provider account owner confirms the contracted settings and deletion process. Keep these decisions with the environment's controlled operating records. Roman has no automatic age-based purge of chat or Gallery history. An age-only Blob lifecycle rule can break a saved comparison.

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
3. Confirmation revokes that Gallery credential and prevents pending requests from saving into the erased Gallery. The admin reports how many uploads or previews still await physical deletion or in-flight settlement. Review the Gallery again after asynchronous cleanup until both counts reach zero. Check that unrelated Galleries still work and that usage totals remain. To open a fresh Gallery, end the current chat and reload the storefront. Roman replaces a verified revoked Gallery credential on restore.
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

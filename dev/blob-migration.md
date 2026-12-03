# Roman image storage cutover

Roman stores private JPEGs in Blob Storage. SQL owns the image IDs, opaque keys, owner and lifecycle. Blob supplies bytes only. The public Gallery and merchant routes, including authorization and download URLs, do not change. The runtime has no filesystem fallback or dual writes. Roman's Compose Azurite is separate from Visualizer and uses its own account, network and volume.

## Existing local installation

Use this only once per file-backed installation, after any [SQLite import](../prisma/legacy-sqlite/README.md). Do not run it on a live writer or try to use the legacy files to verify current data after the cutover. Preserve the original `/data` volume and the local SQL data. Take your usual backups before cutover. Before building the replacement, tag the serving release separately and save its Compose configuration for recovery before resuming traffic.

Build the new image and wait for Roman's SQL and Azurite services before stopping the file-backed admin. Let in-flight uploads and visualization jobs finish before stopping it. Keep it stopped through both commands below.

```powershell
docker compose build admin
docker compose up -d --wait sql azurite
docker compose stop admin
docker compose run --rm --no-deps --entrypoint node admin dev/migrate-media.mjs --apply
docker compose run --rm --no-deps --entrypoint node admin dev/migrate-media.mjs --verify-only
./dev/start.ps1 -SkipBuild
```

Stop if either migration command fails. The CLI reads `/data/roman-media` from the read-only legacy volume, or an explicit `--source` absolute path. It keeps the original keys and copies complete SQL-owned images without overwriting existing objects. It includes retained Before images for surviving previews, verifies stored lengths and upload hashes against SQL, and downloads every destination JPEG to compare SHA-256. Incomplete `.pending` files and files with no retained owner remain in the original volume. Review the aggregate counts to check that no required file was omitted. SQL and legacy bytes are unchanged. A completion marker is written only after verification succeeds. A repeat run before opening traffic verifies matching objects without rewriting them. The normal local startup refuses an incomplete migration while legacy files remain mounted.

After startup, check the admin readiness response and an existing Gallery image or Before/After view with its authorized session. Only Blob-capable releases are supported by the normal rollback command. Before accepting any Blob-only writes, you can recover using the old release **and its original Compose configuration** with the preserved data. After that point, recover with a Blob-capable release or plan explicit reconciliation with traffic stopped. The legacy volume is not a current backup. Back up and restore the live SQL and Blob data together.

## Azure deployment

Provision a Roman-owned storage account and private container outside the app. Disable anonymous Blob access at the account and use HTTPS. Grant the app's managed identity `Storage Blob Data Contributor` scoped to that container. The app verifies the container at startup; it does not create Azure infrastructure. An operator cutover to Azure must provision the container and mount the legacy files read-only before using the same migration CLI with an authorized identity.

- Set `ROMAN_BLOB_SERVICE_URL` to the account endpoint, such as `https://<account>.blob.core.windows.net`, and `ROMAN_BLOB_CONTAINER` to the provisioned container name (`roman-media` by default).
- Use the host's system-assigned managed identity, or set `AZURE_CLIENT_ID` to select a user-assigned identity. Keep `ROMAN_LOCAL_BLOB` and `ROMAN_BLOB_CONNECTION_STRING` unset. The emulator connection is for local and test use.
- Configure retention, backups and network access outside the app. Avoid unrelated age-based deletion rules on the image container: Roman owns deletion and can retain originals for live previews.

[Managed identity for Azure-hosted JavaScript apps](https://learn.microsoft.com/en-us/azure/developer/javascript/sdk/authentication/azure-hosted-apps)

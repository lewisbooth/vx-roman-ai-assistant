# One-time SQLite cutover

This archive keeps the historical SQLite migrations for fixture tests and reference. Do not apply them to SQL Server. The live schema and new migrations are in [`prisma/migrations`](../migrations).

For an existing Roman Docker installation, drain replies, voice connections, and active image work before stopping the backend. Keep Roman stopped until the import succeeds so the old SQLite database cannot move ahead of the snapshot. Start the new SQL service and apply the current Prisma migrations on the empty target database first, but do not start the new backend yet. The importer is not a merge, schema migration, or reset.

From the repository root in PowerShell, make a consistent snapshot without writing to the old volume:

```powershell
docker compose stop admin
if ($LASTEXITCODE -ne 0) { throw 'Could not stop Roman admin' }
# Check that no other process is using the legacy database before continuing.
$snapshotDirectory = (New-Item -ItemType Directory -Force .agents/roman-sqlite-cutover).FullName
$snapshot = Join-Path $snapshotDirectory 'roman.sqlite'
if (Test-Path -LiteralPath $snapshot) { throw 'A cutover snapshot already exists' }
$sqliteBackup = "const { DatabaseSync, backup } = require('node:sqlite'); const db = new DatabaseSync('/data/roman.sqlite', { readOnly: true }); backup(db, '/backup/roman.sqlite').finally(() => db.close());"
docker run --rm --network none --mount 'type=volume,source=roman-ai-data,target=/data,readonly' --mount "type=bind,source=$snapshotDirectory,target=/backup" --entrypoint node node:22-alpine -e $sqliteBackup
if ($LASTEXITCODE -ne 0) { throw 'Could not create the legacy SQLite snapshot' }
```

The snapshot contains private data and Shopify session credentials. Keep it local with restricted access. Do not commit it, attach it to reports, or upload it to cloud storage as part of this workflow. Keep the old Docker volume for rollback.

Generate the current Prisma client. Configure `DATABASE_URL` privately for the exact SQL Server or Azure SQL database accessible from the machine running the import. In the command below, use the name returned by `DB_NAME()` for `--target`, not the host, service name, or connection string.

```powershell
npm run prisma -- generate
# Only for the local Compose target:
. ./dev/sql-env.ps1
$env:DATABASE_URL = Get-RomanLocalSqlConnectionString Roman
node --experimental-sqlite --env-file=.env dev/import-sqlite.mjs --source $snapshot --target Roman --apply
```

The source is opened read-only. All Roman records are copied in dependency order and verified by primary key, field values, and table counts within one transaction. An identical rerun only verifies. Any existing target differences, unexpected legacy schema, or invalid record abort without replacing data. The transaction records a database receipt on success. Console output reports table counts only. SQL Server keeps its own migration history. The SQL import preserves media keys and does not move bytes. Use the [Blob migration runbook](../../dev/blob-migration.md) for existing previews and uploads before starting the new backend.

Only resume the new backend after the import succeeds. A rollback to the old backend before the new backend accepts writes can reuse the original SQLite database and media volume. Once the new backend has accepted writes, the original SQLite file does not include them. Do not switch back without a reconciliation plan.

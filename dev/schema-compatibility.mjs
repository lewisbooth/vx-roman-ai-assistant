import { readdir } from "node:fs/promises";

export class MigrationCompatibilityError extends Error {}

export function assertCompatibleMigrations(required, ledger) {
  const applied = new Set();
  for (const row of ledger) {
    if (row.rolled_back_at !== null) continue;
    if (row.finished_at === null) {
      throw new MigrationCompatibilityError("A SQL migration is incomplete. Inspect the migration job before starting Roman.");
    }
    applied.add(row.migration_name);
  }
  for (const name of required) {
    if (!applied.has(name)) throw new MigrationCompatibilityError("Run this image's migration job before starting Roman.");
  }
}

export async function verifyMigrationLedger(db) {
  const directory = new URL("../prisma/migrations/", import.meta.url);
  const entries = await readdir(directory, { withFileTypes: true });
  const required = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  if (!required.size) throw new MigrationCompatibilityError("The release image contains no SQL migrations.");
  const ledger = await db.$queryRaw`SELECT [migration_name], [finished_at], [rolled_back_at] FROM [dbo].[_prisma_migrations]`;
  assertCompatibleMigrations(required, ledger);
}

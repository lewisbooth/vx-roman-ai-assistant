import { readFile, readdir } from "node:fs/promises";

const legacy = new URL("../../../prisma/legacy-sqlite/migrations/", import.meta.url);

export async function legacyMigrations() {
  return (await readdir(legacy, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

export async function applyLegacyMigrations(database, migrations) {
  for (const name of migrations) {
    database.exec(await readFile(new URL(`${name}/migration.sql`, legacy), "utf8"));
  }
}

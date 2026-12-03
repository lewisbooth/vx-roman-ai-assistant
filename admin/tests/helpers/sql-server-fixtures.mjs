import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";

/** An integer CTE independent of database contents and compatibility level. */
export function fixtureSeries(count) {
  assert.ok(Number.isInteger(count) && count > 0 && count <= 1_000_000);
  return Prisma.sql`
    WITH digits(n) AS (
      SELECT n FROM (VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)) d(n)
    ), seq(n) AS (
      SELECT TOP (${count}) ROW_NUMBER() OVER (ORDER BY (SELECT NULL))
      FROM digits a CROSS JOIN digits b CROSS JOIN digits c
      CROSS JOIN digits d CROSS JOIN digits e CROSS JOIN digits f
    )
  `;
}

/** Require a usable SQL Server index with the given leading key columns. */
export async function assertFixtureIndex(database, table, columns) {
  const rows = await database.$queryRaw`
    SELECT i.index_id AS indexId, c.name AS columnName
    FROM sys.indexes i
    JOIN sys.index_columns k ON k.object_id = i.object_id AND k.index_id = i.index_id
    JOIN sys.columns c ON c.object_id = k.object_id AND c.column_id = k.column_id
    WHERE i.object_id = OBJECT_ID(${"dbo." + table}, N'U')
      AND i.is_disabled = 0 AND i.is_hypothetical = 0 AND k.key_ordinal > 0
    ORDER BY i.index_id, k.key_ordinal
  `;
  const byIndex = Map.groupBy(rows, ({ indexId }) => indexId);
  assert.ok(
    [...byIndex.values()].some((keys) =>
      columns.every((column, position) => keys[position]?.columnName === column),
    ),
    `No index on ${table} starts with (${columns.join(", ")})`,
  );
}

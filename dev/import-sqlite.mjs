import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

class ImportError extends Error {}

const systemDatabases = new Set(["master", "model", "msdb", "tempdb"]);
const validDatabase = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const sourceDateTime =
  /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})?$/u;

function targetDatabaseName(value) {
  if (typeof value !== "string" || !validDatabase.test(value) ||
      systemDatabases.has(value.toLowerCase())) {
    throw new ImportError("An explicit, non-system target database name is required.");
  }
  return value;
}

function column(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

function failure(stage, error) {
  if (error instanceof ImportError) return error;
  const code = error?.code ?? error?.errorCode;
  const suffix = /^P\d{4}$/u.test(code ?? "") ? ` (${code})` : "";
  // Prisma's full errors can contain values and connection details.
  return new ImportError(`${stage} failed${suffix}.`);
}

function legacyValue(field, raw, table) {
  if (raw === null && !field.isRequired) return null;
  const invalid = () => {
    throw new ImportError(`Invalid legacy value in ${table}.${field.name}.`);
  };

  switch (field.type) {
    case "String":
      return typeof raw === "string" ? raw : invalid();
    case "Int":
      return typeof raw === "bigint" && raw >= -2147483648n && raw <= 2147483647n
        ? Number(raw)
        : invalid();
    case "BigInt":
      return typeof raw === "bigint" ? raw : invalid();
    case "Boolean":
      if (raw === 0n) return false;
      if (raw === 1n) return true;
      return invalid();
    case "Float": {
      if (typeof raw !== "bigint" && typeof raw !== "number") return invalid();
      const number = Number(raw);
      return Number.isFinite(number) ? number : invalid();
    }
    case "DateTime": {
      // Prisma used integer Unix milliseconds. SQLite CURRENT_TIMESTAMP
      // defaults (and legacy raw writes) can also produce a UTC string.
      let date;
      if (typeof raw === "bigint") date = new Date(Number(raw));
      if (typeof raw === "string" && sourceDateTime.test(raw)) {
        const iso = raw.replace(" ", "T");
        const day = iso.slice(0, 10);
        const calendarDay = new Date(`${day}T00:00:00Z`);
        if (!Number.isFinite(calendarDay.valueOf()) ||
            calendarDay.toISOString().slice(0, 10) !== day ||
            Number(iso.slice(11, 13)) >= 24) return invalid();
        date = new Date(/(?:Z|[+-]\d{2}:\d{2})$/u.test(iso) ? iso : `${iso}Z`);
      }
      return date && Number.isFinite(date.valueOf()) &&
        date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999 ? date : invalid();
    }
    default:
      throw new ImportError(`Unsupported field type in ${table}.${field.name}.`);
  }
}

function importPlan(db, models) {
  // The receipt is SQL Server cutover metadata, not part of the legacy data.
  const legacyModels = models.filter(({ name }) => name !== "RomanSqliteImport");
  const legacyTables = new Set(
    db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()
      .map(({ name }) => name)
      .filter((name) => name !== "_prisma_migrations" && !name.startsWith("sqlite_")),
  );
  if (legacyTables.size !== legacyModels.length ||
      legacyModels.some(({ name }) => !legacyTables.has(name))) {
    throw new ImportError("Source does not have the expected Roman legacy tables.");
  }

  const waiting = new Map(legacyModels.map((model) => [model.name, model]));
  const built = new Set();
  const result = [];
  while (waiting.size) {
    const sizeBefore = waiting.size;
    for (const model of waiting.values()) {
      const parents = model.fields.filter((field) => field.kind === "object" &&
        field.relationFromFields?.length).map(({ type }) => type);
      if (parents.some((parent) => !built.has(parent))) continue;

      const fields = model.fields.filter(({ kind }) => kind === "scalar");
      const expected = fields.map(({ name }) => name).filter(
        (name) => model.name !== "GuidePdfSource" || name !== "urlKey",
      );
      const observed = new Set(
        db.prepare("SELECT name FROM pragma_table_info(?)").all(model.name)
          .map(({ name }) => name),
      );
      if (observed.size !== expected.length || expected.some((name) => !observed.has(name))) {
        throw new ImportError(`Unexpected legacy columns in ${model.name}.`);
      }
      const key = model.primaryKey?.fields ?? fields.filter(({ isId }) => isId)
        .map(({ name }) => name);
      if (!key.length) throw new ImportError(`No primary key for ${model.name}.`);
      const count = Number(
        db.prepare(`SELECT COUNT(*) AS count FROM ${column(model.name)}`).get().count,
      );
      if (!Number.isSafeInteger(count)) {
        throw new ImportError(`Legacy row count is outside the supported range for ${model.name}.`);
      }
      result.push({
        table: model.name,
        delegate: model.name[0].toLowerCase() + model.name.slice(1),
        key,
        fields,
        count,
        statement: db.prepare(`SELECT * FROM ${column(model.name)}`),
      });
      waiting.delete(model.name);
      built.add(model.name);
    }
    if (sizeBefore === waiting.size) {
      throw new ImportError("The target model relations do not have a supported import ordering.");
    }
  }
  return result;
}

function normalRow(plan, row) {
  const result = {};
  for (const field of plan.fields) {
    result[field.name] = plan.table === "GuidePdfSource" && field.name === "urlKey"
      ? createHash("sha256").update(legacyValue(field, row.url, plan.table)).digest("hex")
      : legacyValue(field, row[field.name], plan.table);
  }
  return result;
}

function signature(row, fields) {
  return JSON.stringify(fields.map((key) => row[key]), (_, value) =>
    typeof value === "bigint" ? { bigint: value.toString() } : value);
}

async function verifyBatch(delegate, { key, fields, table }, expected) {
  const where = key.length === 1
    ? { [key[0]]: { in: expected.map((row) => row[key[0]]) } }
    : { OR: expected.map((row) => Object.fromEntries(key.map((field) => [field, row[field]]))) };
  const observed = await delegate.findMany({ where });
  if (observed.length !== expected.length) {
    throw new ImportError(`Target records differ from the legacy snapshot in ${table}.`);
  }
  const columnNames = fields.map(({ name }) => name);
  const checked = new Map(observed.map((row) => [
    signature(row, key), signature(row, columnNames),
  ]));
  if (expected.some((row) => checked.get(signature(row, key)) !== signature(row, columnNames))) {
    throw new ImportError(`Target records differ from the legacy snapshot in ${table}.`);
  }
}

async function transferTable(delegate, plan, copy) {
  let batch = [];
  let seen = 0;
  // SQL Server allows 2,100 bound parameters and 1,000 rows per INSERT.
  const limit = Math.min(100, Math.floor(1900 / plan.fields.length));
  const flush = async () => {
    if (!batch.length) return;
    if (copy && (await delegate.createMany({ data: batch })).count !== batch.length) {
      throw new ImportError(`Wrong insert count for ${plan.table}.`);
    }
    await verifyBatch(delegate, plan, batch);
    seen += batch.length;
    batch = [];
  };
  plan.statement.setReadBigInts(true);
  for (const source of plan.statement.iterate()) {
    batch.push(normalRow(plan, source));
    if (batch.length === limit) await flush();
  }
  await flush();
  if (seen !== plan.count || await delegate.count() !== seen) {
    throw new ImportError(`Wrong verified count for ${plan.table}.`);
  }
}

export async function importLegacySqlite({ source, target, prisma, models }) {
  targetDatabaseName(target);
  let db;
  let stage = "Opening the legacy SQLite snapshot";
  try {
    if (!(await stat(source)).isFile()) throw new ImportError("Source is not a SQLite snapshot file.");
    db = new DatabaseSync(source, { readOnly: true });
    db.exec("BEGIN");
    stage = "Inspecting the legacy SQLite schema";
    const tables = importPlan(db, models);
    stage = "Connecting to SQL Server";
    return await prisma.$transaction(async (tx) => {
      const [targetRow] = await tx.$queryRaw`SELECT CAST(DB_NAME() AS nvarchar(128)) AS databaseName`;
      if (targetRow?.databaseName !== target) {
        throw new ImportError("SQL Server did not open the explicitly named target database.");
      }
      stage = "Checking the target import receipt";
      const imported = await tx.$queryRaw`
        SELECT [id] FROM [dbo].[_RomanSqliteImport] WHERE [id] = 1
      `;
      const counts = new Map();
      for (const model of tables) {
        stage = `Checking target table ${model.table}`;
        counts.set(model.table, await tx[model.delegate].count());
      }
      const copy = imported.length === 0 && [...counts.values()].every((count) => count === 0);
      if (!copy && tables.some(({ table, count }) => counts.get(table) !== count)) {
        throw new ImportError("The target has data or an import receipt and does not match the source snapshot.");
      }
      for (const plan of tables) {
        stage = `Transferring ${plan.table}`;
        await transferTable(tx[plan.delegate], plan, copy);
      }
      // A local startup with the legacy file still present relies on this
      // receipt. Record it only after verifying every imported table.
      stage = "Recording the verified import receipt";
      await tx.$executeRaw`
        INSERT INTO [dbo].[_RomanSqliteImport] ([id])
        SELECT 1 WHERE NOT EXISTS (
          SELECT 1 FROM [dbo].[_RomanSqliteImport] WHERE [id] = 1
        )
      `;
      stage = "Committing the verified SQL Server import";
      return {
        status: copy ? "imported" : "already-imported",
        tables: Object.fromEntries(tables.map(({ table, count }) => [table, count])),
      };
    }, { isolationLevel: "Serializable", maxWait: 30_000, timeout: 900_000 });
  } catch (error) {
    throw failure(stage, error);
  } finally {
    // Closing the read transaction never changes the source snapshot.
    db?.close();
  }
}

async function main() {
  let args;
  try {
    args = parseArgs({ options: {
      source: { type: "string" },
      target: { type: "string" },
      apply: { type: "boolean" },
    } }).values;
  } catch {
    throw new ImportError("Expected --source <snapshot> --target <database name> --apply.");
  }
  if (!args.source || !args.target || !args.apply) {
    throw new ImportError("Expected --source <snapshot> --target <database name> --apply.");
  }
  targetDatabaseName(args.target);
  const url = process.env.DATABASE_URL;
  if (!url?.startsWith("sqlserver://")) {
    throw new ImportError("Set DATABASE_URL to the target SQL Server connection in the environment.");
  }
  // Do not let Prisma opt-in trace settings print credentials or imported rows.
  delete process.env.DEBUG;
  delete process.env.RUST_LOG;
  const { Prisma, PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient({ datasourceUrl: url, log: [] });
  try {
    const result = await importLegacySqlite({
      source: args.source,
      target: args.target,
      prisma,
      models: Prisma.dmmf.datamodel.models,
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(failure("Roman SQLite import", error).message);
    process.exitCode = 1;
  }
}

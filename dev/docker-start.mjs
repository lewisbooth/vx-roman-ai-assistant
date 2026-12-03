import { spawn } from "node:child_process";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { PrismaClient } from "@prisma/client";

const require = createRequire(import.meta.url);
const localName = "Roman";
class StartupError extends Error {}

function localConnection(database) {
  const password = process.env.MSSQL_SA_PASSWORD;
  if (!password || !/^[A-Za-z0-9!_-]{12,128}$/.test(password)) {
    throw new StartupError("Initialize the local SQL password with dev/start.ps1.");
  }
  return `sqlserver://sql:1433;database=${database};user=sa;password=${password};encrypt=true;trustServerCertificate=true;schema=dbo;connectionLimit=16`;
}

async function withDatabase(url, task) {
  const db = new PrismaClient({ datasourceUrl: url });
  try {
    return await task(db);
  } finally {
    await db.$disconnect();
  }
}

async function prepareLocalDatabase() {
  await withDatabase(localConnection("master"), async (db) => {
    await db.$executeRaw`IF DB_ID(N'Roman') IS NULL
      EXEC(N'CREATE DATABASE [Roman] COLLATE Latin1_General_100_BIN2')`;
    const [state] = await db.$queryRaw`SELECT
      [collation_name] AS [collation], CAST([snapshot_isolation_state] AS int) AS [snapshot],
      CAST([is_read_committed_snapshot_on] AS int) AS [readCommittedSnapshot]
      FROM sys.databases WHERE [name] = N'Roman'`;
    if (state?.collation !== "Latin1_General_100_BIN2") {
      throw new StartupError("The local Roman database has the wrong collation.");
    }
    if (!state.snapshot) await db.$executeRaw`ALTER DATABASE [Roman] SET ALLOW_SNAPSHOT_ISOLATION ON`;
    if (!state.readCommittedSnapshot) await db.$executeRaw`ALTER DATABASE [Roman] SET READ_COMMITTED_SNAPSHOT ON`;
  });
  return localConnection(localName);
}

function childRun(script, args) {
  const child = spawn(process.execPath, [script, ...args], { stdio: "inherit" });
  const terminate = () => child.kill("SIGTERM");
  const interrupt = () => child.kill("SIGINT");
  process.once("SIGTERM", terminate);
  process.once("SIGINT", interrupt);
  return once(child, "exit").then(([code, signal]) => code ?? (signal === "SIGINT" ? 130 : 143))
    .finally(() => {
      process.off("SIGTERM", terminate);
      process.off("SIGINT", interrupt);
    });
}

async function verifyDatabase(url) {
  await withDatabase(url, async (db) => {
    const [state] = await db.$queryRaw`SELECT
      CAST(DATABASEPROPERTYEX(DB_NAME(), N'Collation') AS nvarchar(128)) AS [collation],
      CAST([snapshot_isolation_state] AS int) AS [snapshot],
      CAST([is_read_committed_snapshot_on] AS int) AS [readCommittedSnapshot]
      FROM sys.databases WHERE [name] = DB_NAME()`;
    if (state?.collation !== "Latin1_General_100_BIN2" || state.snapshot !== 1 || state.readCommittedSnapshot !== 1) {
      throw new StartupError("Roman needs Latin1_General_100_BIN2 collation, ALLOW_SNAPSHOT_ISOLATION and READ_COMMITTED_SNAPSHOT.");
    }
  });
}

async function verifyLegacyImport(url) {
  try {
    await stat("/data/roman.sqlite");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const imported = await withDatabase(url, (db) => db.$queryRaw`
    SELECT [id] FROM [dbo].[_RomanSqliteImport] WHERE [id] = 1`);
  if (!imported.length) {
    throw new StartupError("Legacy SQLite data exists. Import and verify it before starting Roman. See prisma/legacy-sqlite/README.md.");
  }
}

async function main() {
  const args = process.argv.slice(2);
  const prepare = args.length === 1 && args[0] === "--prepare";
  if (args.length && !prepare) throw new StartupError("Use no arguments or --prepare.");
  const local = process.env.ROMAN_LOCAL_SQL === "1";
  const url = local ? await prepareLocalDatabase() : process.env.DATABASE_URL;
  if (!url?.startsWith("sqlserver://")) throw new StartupError("Set DATABASE_URL to a SQL Server connection string.");
  process.env.DATABASE_URL = url;
  await verifyDatabase(url);
  const result = await childRun(require.resolve("prisma/build/index.js"), ["migrate", "deploy"]);
  if (result !== 0 || prepare) return result;
  if (local) await verifyLegacyImport(url);
  const serve = path.join(require.resolve("@react-router/serve/package.json"), "../dist/cli.js");
  return childRun(serve, ["./build/server/index.js"]);
}

try {
  process.exitCode = await main();
} catch (error) {
  const detail = error instanceof StartupError ? error.message : "Check that SQL Server is reachable and the connection can access the Roman database.";
  console.error(`Roman startup failed. ${detail}`);
  process.exitCode = 1;
}

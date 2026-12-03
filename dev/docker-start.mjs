import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { PrismaClient } from "@prisma/client";
import { ensurePrivateMediaContainer } from "../admin/visualizations/blob-client.server.mjs";
import { MigrationCompatibilityError, verifyMigrationLedger } from "./schema-compatibility.mjs";

const require = createRequire(import.meta.url);
class StartupError extends Error {}

function localDatabaseUrl(database) {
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
  await withDatabase(localDatabaseUrl("master"), async (db) => {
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

async function preparePrivateMedia(url) {
  const local = process.env.ROMAN_LOCAL_BLOB === "1";
  try {
    try {
      await ensurePrivateMediaContainer();
    } catch (error) {
      if (!local || error.statusCode !== 404 || error.details?.errorCode !== "ContainerNotFound") throw error;
      const existing = await withDatabase(url, async (db) =>
        await db.windowPhoto.findFirst({ where: { bytes: { gt: 0 } }, select: { id: true } }) ||
        await db.visualizationJob.findFirst({ where: { resultKey: { not: null } }, select: { id: true } }));
      if (existing) throw new StartupError("Roman's image container is missing but SQL references images. Restore Blob Storage before starting Roman.");
      await ensurePrivateMediaContainer({ initialize: true });
    }
  } catch (error) {
    if (error instanceof StartupError) throw error;
    throw new StartupError("Check that Roman Blob Storage is configured, reachable and the image container is private.");
  }
}

async function main() {
  const [command = "serve", ...extra] = process.argv.slice(2);
  if (!["serve", "migrate"].includes(command) || extra.length) {
    throw new StartupError("Use the serve or migrate command.");
  }
  const local = process.env.ROMAN_LOCAL_SQL === "1";
  const url = local ? localDatabaseUrl("Roman") : process.env.DATABASE_URL;
  if (!url?.startsWith("sqlserver://")) throw new StartupError("Set DATABASE_URL to a SQL Server connection string.");
  if (local) await prepareLocalDatabase();
  process.env.DATABASE_URL = url;
  await verifyDatabase(url);
  if (local || command === "migrate") {
    const result = await childRun(require.resolve("prisma/build/index.js"), ["migrate", "deploy"]);
    if (result !== 0) return result;
  }
  try {
    await withDatabase(url, verifyMigrationLedger);
  } catch (error) {
    if (error instanceof MigrationCompatibilityError) throw new StartupError(error.message);
    throw new StartupError("Cannot read the SQL migration ledger. Check the migration job and the runtime identity's SELECT permission.");
  }
  if (command === "migrate") return 0;
  await preparePrivateMedia(url);
  const serve = path.join(require.resolve("@react-router/serve/package.json"), "../dist/cli.js");
  return childRun(serve, ["./build/server/index.js"]);
}

try {
  process.exitCode = await main();
} catch (error) {
  const detail = error instanceof StartupError
    ? error.message : "Check that SQL Server is reachable and the connection can access the Roman database.";
  console.error(`Roman startup failed. ${detail}`);
  process.exitCode = 1;
}

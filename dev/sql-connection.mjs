import process from "node:process";

export class RomanSqlConfigurationError extends Error {}

export function getRomanDatabaseUrl(database = "Roman", env = process.env) {
  if (env.ROMAN_LOCAL_SQL === "1") {
    const password = env.MSSQL_SA_PASSWORD;
    if (!password || !/^[A-Za-z0-9!_-]{12,128}$/.test(password)) {
      throw new RomanSqlConfigurationError("Initialize the local SQL password with dev/start.ps1.");
    }
    if (database !== "Roman" && database !== "master") {
      throw new RomanSqlConfigurationError("Unexpected local Roman database name.");
    }
    return `sqlserver://sql:1433;database=${database};user=sa;password=${password};encrypt=true;trustServerCertificate=true;schema=dbo;connectionLimit=16`;
  }
  if (!env.DATABASE_URL?.startsWith("sqlserver://")) {
    throw new RomanSqlConfigurationError("Set DATABASE_URL to a SQL Server connection string.");
  }
  return env.DATABASE_URL;
}

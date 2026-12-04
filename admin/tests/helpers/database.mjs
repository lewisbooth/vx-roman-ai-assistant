import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PrismaClient } from "@prisma/client";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));
const prisma = createRequire(import.meta.url).resolve("prisma/build/index.js");

export function createTestConversation(repository, shop, origin, galleryOwnerId) {
  return repository.createConversation(shop, origin, randomBytes(32).toString("base64url"), galleryOwnerId);
}

export async function createTestShopperProfile(database, shop, origin) {
  const { id } = await database.romanProfile.create({
    data: { id: randomUUID(), tokenHash: randomBytes(32).toString("hex"), shop, origin },
    select: { id: true },
  });
  return id;
}

function testServerUrl(name) {
  const url = process.env.ROMAN_TEST_DATABASE_URL?.trim();
  if (!url?.startsWith("sqlserver://")) {
    throw new Error("Set ROMAN_TEST_DATABASE_URL to a SQL Server master URL on the local test instance.");
  }
  const firstProperty = url.indexOf(";");
  const server = firstProperty < 0 ? url : url.slice(0, firstProperty);
  const properties = [];
  // Preserve braces around values such as passwords containing semicolons.
  const token = /;\s*([^;=]+)=\s*(\{(?:[^}]|}})*\}|[^;]*)/gy;
  let offset = server.length;
  let databaseSeen = false;
  while (offset < url.length && url.slice(offset) !== ";") {
    token.lastIndex = offset;
    const match = token.exec(url);
    if (!match || (token.lastIndex < url.length && url[token.lastIndex] !== ";")) {
      throw new Error("ROMAN_TEST_DATABASE_URL contains an invalid SQL Server property.");
    }
    offset = token.lastIndex;
    const key = match[1].trim().toLowerCase();
    if (key === "database" || key === "initial catalog") {
      if (databaseSeen || !/^(?:master|\{master\})$/i.test(match[2].trim())) {
        throw new Error("ROMAN_TEST_DATABASE_URL must select only the master database.");
      }
      databaseSeen = true;
    } else {
      properties.push(match[0]);
    }
  }
  return `${server};database=${name}${properties.join("")}`;
}

// Keep the master connection separate and only drop the generated database.
// Callers must disconnect their ordinary clients before disposing the fixture.
export async function createTestDatabase() {
  const name = `roman_test_${randomUUID().replaceAll("-", "")}`;
  const url = testServerUrl(name);
  const admin = new PrismaClient({ datasourceUrl: testServerUrl("master") });
  let created = false;
  const dispose = async () => {
    try {
      // Prisma closes its client before this, but SQL Server can still report a
      // transient session on the exclusively owned test database. Keep both
      // statements in one batch so no other connection takes the single slot.
      if (created) await admin.$executeRawUnsafe(`
        ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
        DROP DATABASE [${name}];
      `);
    } finally {
      created = false;
      await admin.$disconnect();
    }
  };

  try {
    await admin.$executeRawUnsafe(`CREATE DATABASE [${name}] COLLATE Latin1_General_100_BIN2`);
    created = true;
    await admin.$executeRawUnsafe(`ALTER DATABASE [${name}] SET ALLOW_SNAPSHOT_ISOLATION ON`);
    await admin.$executeRawUnsafe(`ALTER DATABASE [${name}] SET READ_COMMITTED_SNAPSHOT ON`);
    try {
      await run(process.execPath, [prisma, "migrate", "deploy"], {
        cwd: root,
        env: { ...process.env, DATABASE_URL: url, CHECKPOINT_DISABLE: "1" },
        timeout: 120_000,
        maxBuffer: 1024 * 1024,
      });
    } catch (error) {
      const redact = (output = "") => output.replaceAll(url, "[test database URL]");
      throw new Error(`Test database migration failed: ${redact(error.stdout)}\n${redact(error.stderr)}`);
    }
  } catch (error) {
    try {
      await dispose();
    } catch (cleanup) {
      throw new Error("SQL Server fixture setup and cleanup both failed", { cause: [error, cleanup] });
    }
    throw error;
  }
  return { url, dispose };
}

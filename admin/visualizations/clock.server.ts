import type { Prisma } from "@prisma/client";
import prisma from "../db.server";

export async function mediaSqlNow(db: Prisma.TransactionClient = prisma) {
  const [row] = await db.$queryRaw<{ now: Date }[]>`SELECT SYSUTCDATETIME() AS [now]`;
  return row.now;
}

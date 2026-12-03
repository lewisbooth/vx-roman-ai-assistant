import process from "node:process";
import { pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";

/** Invalidate this owner's Gallery credential and current linked chat credentials together. */
export async function galleryAccess(db, shop, ownerId, revoke = false) {
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.myshopify\.com$/.test(shop) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(ownerId)) {
    throw new Error("Invalid shop or Gallery owner");
  }
  return db.$transaction(async tx => {
    const owner = await tx.galleryOwner.findFirstOrThrow({ where: { id: ownerId, shop }, select: { revokedAt: true } });
    const where = { shop, galleryOwnerId: ownerId };
    const now = new Date();
    const conversations = await tx.conversation.count({ where });
    if (revoke) {
      await tx.galleryOwner.updateMany({ where: { id: ownerId, shop, revokedAt: null }, data: { revokedAt: now } });
      // A renewal already in flight may update its expiry after this transaction.
      // Rotate each hash as well so the saved bearer stays unusable.
      await tx.$executeRaw`
        UPDATE [dbo].[Conversation]
        SET [credentialExpiresAt] = ${now},
            [credentialHash] = LOWER(CONVERT(char(64), HASHBYTES('SHA2_256', CONVERT(binary(16), NEWID())), 2)),
            [updatedAt] = ${now}
        WHERE [shop] = ${shop} AND [galleryOwnerId] = ${ownerId}
          AND (${owner.revokedAt === null ? 1 : 0} = 1 OR [credentialExpiresAt] > ${now})`;
    }
    return { conversations, revoked: revoke || Boolean(owner.revokedAt) };
  }, { isolationLevel: "Serializable" });
}

async function main() {
  const [shop, ownerId, action, ...extra] = process.argv.slice(2);
  const url = process.env.ROMAN_OPERATOR_DATABASE_URL;
  if (!url || extra.length || action !== undefined && action !== "--revoke") {
    throw new Error("Expected explicit operator database, shop, Gallery owner and optional --revoke");
  }
  const db = new PrismaClient({ datasourceUrl: url });
  try {
    console.log(JSON.stringify(await galleryAccess(db, shop, ownerId, action === "--revoke")));
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Gallery access check failed. Verify the operator database, permissions, exact shop and owner ID.");
    process.exitCode = 1;
  });
}

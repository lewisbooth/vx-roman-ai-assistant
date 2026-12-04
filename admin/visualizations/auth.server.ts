import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import prisma from "../db.server";
import { storefrontInstallationActive } from "../storefront-installation.server";
import { allowedOrigin, authorizeStorefrontCredential } from "../conversations/auth.server";
import { ClosedGalleryError, ConversationError } from "../conversations/errors.server";
import { isMediaId } from "../../shared/visualizations";
import { isConversationStorefrontForShop } from "../../shared/storefronts";
import { lockSqlResource } from "../sql-lock.server";
import { mediaSqlNow } from "./clock.server";
import { customerContentCutoff } from "../retention/cutoff.server";

export const galleryTokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
export type GalleryIdentity = { id: string; shop: string; origin: string };
export class RevokedGalleryError extends ConversationError {
  constructor() {
    super(401, "Gallery authorization failed.");
  }
}

const MAX_NEW_GALLERIES_PER_WINDOW = 100;
const NEW_GALLERY_WINDOW_MS = 10 * 60 * 1000;
export async function createGalleryOwner(shop: string, origin: string) {
  if (!isConversationStorefrontForShop(shop, origin)) throw new ConversationError(401, "Gallery authorization failed.");
  const token = randomBytes(32).toString("base64url");
  const owner = await prisma.$transaction(async tx => {
    await lockSqlResource(tx, `RomanGalleryBootstrap:${shop}`);
    const now = await mediaSqlNow(tx);
    const count = await tx.galleryOwner.count({ where: {
      shop, createdAt: { gt: new Date(now.getTime() - NEW_GALLERY_WINDOW_MS) },
    } });
    if (count >= MAX_NEW_GALLERIES_PER_WINDOW) {
      throw new ConversationError(429, "Too many new galleries. Please try again later.");
    }
    return tx.galleryOwner.create({
      data: { id: randomUUID(), shop, origin, tokenHash: galleryTokenHash(token), createdAt: now, lastSeenAt: now },
      select: { id: true },
    });
  }, { maxWait: 10_000 });
  return { ownerId: owner.id, token, apiBaseUrl: `${new URL(process.env.SHOPIFY_APP_URL!).origin}/api/gallery` };
}
export async function authorizeGallery(id: string, token: string, origin: string, shop?: string): Promise<GalleryIdentity> {
  if (!isMediaId(id) || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new ConversationError(401, "Gallery authorization failed.");
  const owner = await prisma.galleryOwner.findUnique({
    where: { id },
    select: { shop: true, origin: true, createdAt: true, revokedAt: true, tokenHash: true, lastSeenAt: true },
  });
  const valid = timingSafeEqual(Buffer.from(galleryTokenHash(token), "hex"), Buffer.from(owner?.tokenHash ?? "0".repeat(64), "hex"));
  if (!valid || !owner || owner.origin !== origin || (shop && owner.shop !== shop) || !isConversationStorefrontForShop(owner.shop, origin))
    throw new ConversationError(401, "Gallery authorization failed.");
  if (!await storefrontInstallationActive(owner.shop, prisma, owner.createdAt)) {
    if (await storefrontInstallationActive(owner.shop)) throw new RevokedGalleryError();
    throw new ConversationError(401, "Gallery authorization failed.");
  }
  const now = new Date();
  const cutoff = customerContentCutoff(now);
  if (owner.revokedAt || owner.createdAt <= cutoff) throw new RevokedGalleryError();
  const refreshBefore = new Date(now.getTime() - 86_400_000);
  if (owner.lastSeenAt < refreshBefore) {
    await prisma.galleryOwner.updateMany({
      where: { id, revokedAt: null, createdAt: { gt: cutoff }, lastSeenAt: { lt: refreshBefore } },
      data: { lastSeenAt: now },
    });
  }
  return { id, shop: owner.shop, origin };
}
export async function authenticateGallery(request: Request, id?: string) {
  const origin = allowedOrigin(request);
  const token = request.headers.get("Authorization")?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
  if (!id || !origin || !token) throw new ConversationError(401, "Gallery authorization failed.");
  try {
    return await authorizeGallery(id, token, origin);
  } catch (error) {
    if (!(error instanceof RevokedGalleryError)) throw error;
    throw new ClosedGalleryError();
  }
}

export async function forgetGallery(owner: GalleryIdentity) {
  await prisma.galleryOwner.updateMany({
    where: { id: owner.id, shop: owner.shop, origin: owner.origin, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}
export async function linkGalleryConversation(owner: GalleryIdentity, id: string, token: string) {
  const credential = await authorizeStorefrontCredential(id, token, owner.origin, owner.shop);
  return linkAuthorizedGalleryConversation(owner, credential);
}

export async function linkAuthorizedGalleryConversation(
  owner: GalleryIdentity,
  credential: Awaited<ReturnType<typeof authorizeStorefrontCredential>>,
) {
  const { id, shop, origin, status, galleryOwnerId } = credential;
  if (owner.shop !== shop || owner.origin !== origin)
    throw new ConversationError(401, "Gallery authorization failed.");
  if (status === "active") {
    if (galleryOwnerId === owner.id) return id;
    const where = { id, shop, origin, status: "active" };
    const linked = await prisma.conversation.updateMany({
      where: {
        ...where,
        galleryOwnerId,
        ...(galleryOwnerId === null ? {} : {
          galleryOwner: { is: { OR: [
            { revokedAt: { not: null } },
            { createdAt: { lte: customerContentCutoff() } },
          ] } },
        }),
      },
      data: { galleryOwnerId: owner.id, selectedWindowPhotoId: null, revision: { increment: 1 } },
    });
    if (linked.count) return id;
    // Another authorized tab may link the same owner before this update.
    if (await prisma.conversation.findFirst({
      where: { ...where, galleryOwnerId: owner.id },
      select: { id: true },
    })) return id;
  }
  throw new ConversationError(409, "This chat is linked to a different gallery or has ended.");
}

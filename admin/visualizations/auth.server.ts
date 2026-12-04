import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import prisma from "../db.server";
import { hasStorefrontAccess, OFFLINE_SESSION_ID_PREFIX } from "../storefront-installation.server";
import { allowedOrigin, authorizeStorefrontCredential } from "../conversations/auth.server";
import { ConversationError } from "../conversations/errors.server";
import { isMediaId } from "../../shared/visualizations";
import { isConversationStorefrontForShop } from "../../shared/storefronts";
import { lockSqlResource } from "../sql-lock.server";
import { mediaSqlNow } from "./clock.server";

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
    select: { shop: true, origin: true, revokedAt: true, tokenHash: true, lastSeenAt: true },
  });
  const valid = timingSafeEqual(Buffer.from(galleryTokenHash(token), "hex"), Buffer.from(owner?.tokenHash ?? "0".repeat(64), "hex"));
  if (!valid || !owner || owner.origin !== origin || (shop && owner.shop !== shop) || !isConversationStorefrontForShop(owner.shop, origin))
    throw new ConversationError(401, "Gallery authorization failed.");
  const installation = await prisma.session.findUnique({
    where: { id: OFFLINE_SESSION_ID_PREFIX + owner.shop, shop: owner.shop, isOnline: false },
    select: { accessToken: true, scope: true },
  });
  if (!hasStorefrontAccess(Boolean(installation?.accessToken), installation?.scope))
    throw new ConversationError(401, "Gallery authorization failed.");
  if (owner.revokedAt) throw new RevokedGalleryError();
  if (owner.lastSeenAt.getTime() < Date.now() - 86_400_000) await prisma.galleryOwner.update({ where: { id }, data: { lastSeenAt: new Date() } });
  return { id, shop: owner.shop, origin };
}
export async function authenticateGallery(request: Request, id?: string) {
  const origin = allowedOrigin(request);
  const token = request.headers.get("Authorization")?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
  if (!id || !origin || !token) throw new ConversationError(401, "Gallery authorization failed.");
  return authorizeGallery(id, token, origin);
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
    if (galleryOwnerId === null) {
      const where = { id, shop, origin, status: "active" };
      const linked = await prisma.conversation.updateMany({
        where: { ...where, galleryOwnerId: null },
        data: { galleryOwnerId: owner.id, revision: { increment: 1 } },
      });
      if (linked.count) return id;
      // Another authorized request for this same owner can win the first-link
      // race and publish the new revision. Reconcile without another write.
      if (await prisma.conversation.findFirst({
        where: { ...where, galleryOwnerId: owner.id },
        select: { id: true },
      })) return id;
    }
  }
  throw new ConversationError(409, "This chat is linked to a different gallery or has ended.");
}

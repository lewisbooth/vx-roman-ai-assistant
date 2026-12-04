import type { Prisma } from "@prisma/client";
import { CONVERSATION_STOREFRONTS } from "../../shared/storefronts";
import { storefrontInstallationActive } from "../storefront-installation.server";

/** Leave room for other active installations to reach a small minimum share. */
export async function hasStorefrontCapacity(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  shop: string,
  capacity: number,
  usedByShop: ReadonlyMap<string, number>,
): Promise<boolean> {
  const occupied = [...usedByShop.values()].reduce((sum, count) => sum + count, 0);
  if (occupied >= capacity) return false;

  const otherShops = Object.keys(CONVERSATION_STOREFRONTS).filter((candidate) => candidate !== shop);
  const installed = await Promise.all(otherShops.map((candidate) => storefrontInstallationActive(candidate, db)));
  const protectedPerShop = Math.min(
    Math.max(1, Math.floor(capacity / 10)),
    Math.floor(capacity / (1 + installed.filter(Boolean).length)),
  );
  const protectedSlots = otherShops.reduce((total, candidate, index) => {
    if (!installed[index]) return total;
    return total + Math.max(0, protectedPerShop - (usedByShop.get(candidate) ?? 0));
  }, 0);
  return occupied < capacity - protectedSlots;
}

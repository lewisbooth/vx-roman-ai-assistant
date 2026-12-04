import { Prisma } from "@prisma/client";
import prisma from "./db.server";

// Shopify's app proxy uses the offline installation keyed by permanent shop.
export const OFFLINE_SESSION_ID_PREFIX = "offline_";

export const installationEnabled = Prisma.sql`
  lifecycle.[uninstalledAt] IS NULL OR lifecycle.[authorizedAt] > lifecycle.[uninstalledAt]
`;

export const installationScope = Prisma.sql`
  CASE WHEN lifecycle.[scopeUpdatedAt] IS NOT NULL AND
    (lifecycle.[authorizedAt] IS NULL OR lifecycle.[scopeUpdatedAt] >= lifecycle.[authorizedAt])
    THEN lifecycle.[scope] ELSE installation.[scope] END
`;

export function hasStorefrontAccess(
  hasAccessToken: boolean | null,
  scope: string | null | undefined,
): boolean {
  return Boolean(hasAccessToken && scope?.split(",").some((entry) => entry.trim() === "write_app_proxy"));
}

/** Read permission without refreshing a token. A supplied record must belong to the current installation. */
export async function storefrontInstallationActive(
  shop: string,
  db: Pick<Prisma.TransactionClient, "$queryRaw"> = prisma,
  recordCreatedAt?: Date,
) {
  const [installation] = await db.$queryRaw<{ scope: string | null }[]>`
    SELECT ${installationScope} AS [scope]
    FROM [dbo].[Session] installation
    LEFT JOIN [dbo].[ShopifyInstallationState] lifecycle ON lifecycle.[shop] = installation.[shop]
    WHERE installation.[id] = ${OFFLINE_SESSION_ID_PREFIX + shop} AND installation.[shop] = ${shop}
      AND installation.[isOnline] = 0 AND DATALENGTH(installation.[accessToken]) > 0
      AND (${installationEnabled})
      ${recordCreatedAt ? Prisma.sql`AND (lifecycle.[uninstalledAt] IS NULL OR lifecycle.[uninstalledAt] < ${recordCreatedAt})` : Prisma.empty}
  `;
  return hasStorefrontAccess(Boolean(installation), installation?.scope);
}

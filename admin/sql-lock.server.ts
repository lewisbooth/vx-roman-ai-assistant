import type { Prisma } from "@prisma/client";

type LockResource = "RomanApiAvailability" | "RomanGalleryCapacity" | "RomanRoomAnalysis" | "RomanVoiceCapacity" | `RomanProfile:${string}` | `RomanGalleryBootstrap:${string}` | `RomanShopInstallation:${string}` | `RomanJourney:${string}` | `RomanChatStarts:${string}`;

/** Protect a service-wide check and write, even when there is no row to lock yet. */
export async function lockSqlResource(
  transaction: Prisma.TransactionClient,
  resource: LockResource,
): Promise<void> {
  const [lock] = await transaction.$queryRaw<{ result: number }[]>`
    DECLARE @lockResult INT;
    EXEC @lockResult = sys.sp_getapplock
      @Resource = ${resource}, @LockMode = 'Exclusive', @LockOwner = 'Transaction',
      @LockTimeout = 2500;
    SELECT @lockResult AS [result];
  `;
  if (!lock || lock.result < 0) {
    const label = resource.split(":", 1)[0];
    throw new Error(`Could not acquire SQL lock ${label} (${lock?.result ?? "missing result"}).`);
  }
}

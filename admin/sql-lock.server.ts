import type { Prisma } from "@prisma/client";

type LockResource = "RomanApiAvailability" | "RomanGalleryCapacity" | "RomanRoomAnalysis" | "RomanVoiceCapacity" | "RomanQuotaLedgerSeed" | `RomanProfile:${string}` | `RomanGalleryBootstrap:${string}` | `RomanShopInstallation:${string}` | `RomanJourney:${string}` | `RomanChatStarts:${string}` | `RomanModelUsage:${string}` | `RomanProviderSpend:${string}`;

export class SqlResourceLockError extends Error {
  constructor(
    readonly lockClass: string,
    readonly lockResult: number | null,
    readonly lockElapsedMs: number,
  ) {
    super(`Could not acquire SQL lock ${lockClass} (${lockResult ?? "missing result"}).`);
    this.name = "SqlResourceLockError";
  }
}

/** Protect a service-wide check and write, even when there is no row to lock yet. */
export async function lockSqlResource(
  transaction: Prisma.TransactionClient,
  resource: LockResource,
  timeoutMs = 2500,
): Promise<void> {
  const started = performance.now();
  const [lock] = await transaction.$queryRaw<{ result: number }[]>`
    DECLARE @lockResult INT;
    EXEC @lockResult = sys.sp_getapplock
      @Resource = ${resource}, @LockMode = 'Exclusive', @LockOwner = 'Transaction',
      @LockTimeout = ${timeoutMs};
    SELECT @lockResult AS [result];
  `;
  if (!lock || !Number.isInteger(lock.result) || lock.result < 0)
    throw new SqlResourceLockError(
      resource.split(":", 1)[0],
      Number.isInteger(lock?.result) ? lock.result : null,
      Math.round(performance.now() - started),
    );
}

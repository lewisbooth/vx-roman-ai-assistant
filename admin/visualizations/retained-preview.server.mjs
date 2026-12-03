export const PREPARATION_JOB_STATUSES = ["awaiting_product", "preparing_assets"];
export const ACTIVE_JOB_STATUSES = [...PREPARATION_JOB_STATUSES, "generating", "saving"];

// Pending previews need their original to finish. A published result also owns
// the original for comparison. Other job rows remain as history and receipts.
export const retainedPreviewWhere = {
  deletedAt: null,
  OR: [
    { status: { in: ACTIVE_JOB_STATUSES } },
    { status: "completed", resultKey: { not: null } },
  ],
};

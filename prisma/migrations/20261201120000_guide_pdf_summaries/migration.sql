CREATE TABLE "GuidePdfSource" (
    "url" TEXT NOT NULL PRIMARY KEY,
    "sha256" TEXT NOT NULL,
    "verifiedAt" DATETIME NOT NULL,
    "lastModified" DATETIME,
    "etag" TEXT
);

CREATE TABLE "GuidePdfSummary" (
    "sha256" TEXT NOT NULL,
    "formatVersion" INTEGER NOT NULL,
    "summaryJson" TEXT,
    "model" TEXT,
    "summarizedAt" DATETIME,
    "leaseToken" TEXT,
    "leaseExpiresAt" DATETIME,

    PRIMARY KEY ("sha256", "formatVersion")
);

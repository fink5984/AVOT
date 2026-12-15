-- The status line of a catalog, per lot: kept with a stamp of everything the lot comes from, so a lot that did not change is not worked out again. Additive only.
CREATE TABLE "LotSyncCache" (
    "lotId" UUID NOT NULL,
    "catalogId" UUID NOT NULL,
    "stamp" TEXT NOT NULL,
    "light" JSONB NOT NULL,
    "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LotSyncCache_pkey" PRIMARY KEY ("lotId")
);

CREATE INDEX "LotSyncCache_catalogId_idx" ON "LotSyncCache"("catalogId");

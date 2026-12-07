-- External sales platforms (Bidspirit): new tables only; no existing table or row is changed.
-- CreateTable
CREATE TABLE "PlatformConnection" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "auctionHouseId" UUID NOT NULL,
    "platform" TEXT NOT NULL DEFAULT 'bidspirit',
    "mode" TEXT NOT NULL DEFAULT 'MOCK',
    "baseUrl" TEXT,
    "writesEnabled" BOOLEAN NOT NULL DEFAULT false,
    "writesEnabledAt" TIMESTAMP(3),
    "writesEnabledById" UUID,
    "secretsEnc" TEXT,
    "sessionEnc" TEXT,
    "status" TEXT NOT NULL DEFAULT 'NOT_TESTED',
    "statusMessage" TEXT,
    "checkedAt" TIMESTAMP(3),
    "accountLabel" TEXT,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "verified" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExternalSale" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "catalogId" UUID NOT NULL,
    "connectionId" UUID NOT NULL,
    "platform" TEXT NOT NULL DEFAULT 'bidspirit',
    "environment" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "externalNumber" TEXT,
    "name" TEXT,
    "currency" TEXT,
    "currencyDeclared" BOOLEAN NOT NULL DEFAULT false,
    "createdHere" BOOLEAN NOT NULL DEFAULT false,
    "categories" JSONB NOT NULL DEFAULT '[]',
    "linkedById" UUID,
    "linkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "unlinkedAt" TIMESTAMP(3),
    "firstSyncCompletedAt" TIMESTAMP(3),
    "lastCheckedAt" TIMESTAMP(3),

    CONSTRAINT "ExternalSale_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExternalLot" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "saleId" UUID NOT NULL,
    "lotId" UUID NOT NULL,
    "externalId" TEXT,
    "externalIndex" TEXT,
    "status" TEXT NOT NULL DEFAULT 'NEW',
    "createStartedAt" TIMESTAMP(3),
    "originalSnapshot" JSONB,
    "originalAt" TIMESTAMP(3),
    "originalById" UUID,
    "syncedSnapshot" JSONB,
    "syncedHash" TEXT,
    "syncedAt" TIMESTAMP(3),
    "syncedById" UUID,
    "remoteBaseline" JSONB,
    "verification" JSONB,
    "conflict" JSONB,
    "lastError" TEXT,
    "postponedHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ExternalLot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExternalImage" (
    "id" UUID NOT NULL,
    "externalLotId" UUID NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "inventoryItemId" UUID,
    "contentHash" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "isMain" BOOLEAN NOT NULL DEFAULT false,
    "uploadedFile" TEXT,
    "attachBefore" JSONB,
    "remoteName" TEXT,
    "status" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ExternalImage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SyncRun" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "saleId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "approvals" JSONB NOT NULL DEFAULT '{}',
    "summary" JSONB,
    "error" TEXT,
    "jobId" UUID,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "cancelRequestedAt" TIMESTAMP(3),

    CONSTRAINT "SyncRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SyncRunItem" (
    "id" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "externalLotId" UUID NOT NULL,
    "lotId" UUID NOT NULL,
    "lotNumber" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "action" TEXT,
    "changes" JSONB,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "imagesTotal" INTEGER NOT NULL DEFAULT 0,
    "imagesDone" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "errorKind" TEXT,
    "log" JSONB,
    "externalId" TEXT,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "SyncRunItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PlatformConnection_organizationId_idx" ON "PlatformConnection"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformConnection_auctionHouseId_platform_key" ON "PlatformConnection"("auctionHouseId", "platform");

-- CreateIndex
CREATE INDEX "ExternalSale_organizationId_idx" ON "ExternalSale"("organizationId");

-- CreateIndex
CREATE INDEX "ExternalSale_catalogId_environment_idx" ON "ExternalSale"("catalogId", "environment");

-- CreateIndex
CREATE INDEX "ExternalLot_lotId_idx" ON "ExternalLot"("lotId");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalLot_saleId_lotId_key" ON "ExternalLot"("saleId", "lotId");

-- CreateIndex
CREATE INDEX "ExternalImage_externalLotId_status_idx" ON "ExternalImage"("externalLotId", "status");

-- CreateIndex
CREATE INDEX "SyncRun_saleId_createdAt_idx" ON "SyncRun"("saleId", "createdAt");

-- CreateIndex
CREATE INDEX "SyncRun_organizationId_status_idx" ON "SyncRun"("organizationId", "status");

-- CreateIndex
CREATE INDEX "SyncRunItem_externalLotId_idx" ON "SyncRunItem"("externalLotId");

-- CreateIndex
CREATE INDEX "SyncRunItem_lotId_idx" ON "SyncRunItem"("lotId");

-- CreateIndex
CREATE UNIQUE INDEX "SyncRunItem_runId_externalLotId_key" ON "SyncRunItem"("runId", "externalLotId");

-- AddForeignKey
ALTER TABLE "ExternalSale" ADD CONSTRAINT "ExternalSale_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "PlatformConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalSale" ADD CONSTRAINT "ExternalSale_catalogId_fkey" FOREIGN KEY ("catalogId") REFERENCES "Catalog"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalLot" ADD CONSTRAINT "ExternalLot_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "ExternalSale"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalImage" ADD CONSTRAINT "ExternalImage_externalLotId_fkey" FOREIGN KEY ("externalLotId") REFERENCES "ExternalLot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SyncRun" ADD CONSTRAINT "SyncRun_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "ExternalSale"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SyncRunItem" ADD CONSTRAINT "SyncRunItem_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SyncRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- one live link per catalog and environment; one catalog per platform sale
CREATE UNIQUE INDEX "ExternalSale_catalog_live_key" ON "ExternalSale"("catalogId", "environment") WHERE "unlinkedAt" IS NULL;
CREATE UNIQUE INDEX "ExternalSale_external_live_key" ON "ExternalSale"("environment", "externalId") WHERE "unlinkedAt" IS NULL;
-- two AVOT lots never point at the same platform lot
CREATE UNIQUE INDEX "ExternalLot_external_key" ON "ExternalLot"("saleId", "externalId") WHERE "externalId" IS NOT NULL;
-- at most one unfinished synchronization per linked sale
CREATE UNIQUE INDEX "SyncRun_sale_active_key" ON "SyncRun"("saleId") WHERE "status" IN ('QUEUED', 'RUNNING', 'NEEDS_ATTENTION');

-- the record of the first verified upload is never rewritten
CREATE FUNCTION external_lot_original_is_final() RETURNS trigger AS $$
BEGIN
  IF OLD."originalSnapshot" IS NOT NULL AND (NEW."originalSnapshot" IS DISTINCT FROM OLD."originalSnapshot" OR NEW."originalAt" IS DISTINCT FROM OLD."originalAt") THEN
    RAISE EXCEPTION 'ExternalLot.originalSnapshot is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ExternalLot_original_final" BEFORE UPDATE ON "ExternalLot" FOR EACH ROW EXECUTE FUNCTION external_lot_original_is_final();

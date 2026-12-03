-- AI 2.0: additive only (new nullable / defaulted columns and new tables). No existing row is rewritten.
-- AlterTable
ALTER TABLE "AiSettings" ADD COLUMN     "pipeline" JSONB;

-- AlterTable
ALTER TABLE "AiSettingsVersion" ADD COLUMN     "pipeline" JSONB;

-- AlterTable
ALTER TABLE "InventoryAnalysis" ADD COLUMN     "checkpoint" JSONB,
ADD COLUMN     "lockToken" UUID,
ADD COLUMN     "outputs" JSONB,
ADD COLUMN     "pipelineVersion" INTEGER,
ADD COLUMN     "progress" JSONB;

-- AlterTable
ALTER TABLE "Job" ADD COLUMN     "deferrals" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "leaseExpiresAt" TIMESTAMP(3),
ADD COLUMN     "lockToken" UUID,
ADD COLUMN     "lockedBy" TEXT,
ADD COLUMN     "priority" INTEGER,
ADD COLUMN     "startedAt" TIMESTAMP(3),
ADD COLUMN     "waitReason" TEXT;

-- CreateTable
CREATE TABLE "AiCall" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "limitKey" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "runId" UUID,
    "jobId" UUID,
    "inventoryItemId" UUID,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "leaseUntil" TIMESTAMP(3) NOT NULL,
    "ok" BOOLEAN,
    "errorKind" TEXT,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "estimatedTokens" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "costUsd" DECIMAL(12,6),

    CONSTRAINT "AiCall_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiCooldown" (
    "limitKey" TEXT NOT NULL,
    "until" TIMESTAMP(3) NOT NULL,
    "reason" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiCooldown_pkey" PRIMARY KEY ("limitKey")
);

-- CreateTable
CREATE TABLE "Category" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "code" TEXT,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Category_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ItemCategory" (
    "inventoryItemId" UUID NOT NULL,
    "categoryId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "source" TEXT NOT NULL,
    "confidence" TEXT,
    "runId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ItemCategory_pkey" PRIMARY KEY ("inventoryItemId","categoryId")
);

-- CreateTable
CREATE TABLE "ItemAiState" (
    "inventoryItemId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "runId" UUID,
    "highlight" JSONB,
    "designCopy" JSONB,
    "categoriesTouchedAt" TIMESTAMP(3),
    "galleryTouchedAt" TIMESTAMP(3),
    "cropsTouchedAt" TIMESTAMP(3),
    "contentHash" TEXT,
    "imagesFingerprint" TEXT,
    "valuationStale" TEXT,
    "galleryStale" TEXT,
    "designStale" TEXT,
    "finalizeStatus" TEXT,
    "finalizeHash" TEXT,
    "finalizeNotes" JSONB,
    "finalizedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ItemAiState_pkey" PRIMARY KEY ("inventoryItemId")
);

-- CreateTable
CREATE TABLE "ItemValuation" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "inventoryItemId" UUID,
    "lotId" UUID,
    "runId" UUID,
    "source" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "low" DECIMAL(12,2),
    "high" DECIMAL(12,2),
    "mid" DECIMAL(12,2),
    "opening" DECIMAL(12,2),
    "confidence" TEXT,
    "rationale" TEXT,
    "warning" TEXT,
    "factorsUp" JSONB,
    "factorsDown" JSONB,
    "comparables" JSONB,
    "contentHash" TEXT,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ItemValuation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ItemCrop" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "inventoryItemId" UUID NOT NULL,
    "sourceAssetId" UUID NOT NULL,
    "sourceKind" TEXT NOT NULL,
    "sourceFingerprint" TEXT NOT NULL,
    "findingKey" TEXT,
    "kind" TEXT NOT NULL,
    "box" JSONB NOT NULL,
    "aiBox" JSONB,
    "caption" TEXT,
    "reason" TEXT,
    "confidence" TEXT,
    "forGallery" BOOLEAN NOT NULL DEFAULT true,
    "forDesign" BOOLEAN NOT NULL DEFAULT false,
    "storageKey" TEXT NOT NULL,
    "thumbKey" TEXT NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "lowResolution" BOOLEAN NOT NULL DEFAULT false,
    "source" TEXT NOT NULL,
    "runId" UUID,
    "removedAt" TIMESTAMP(3),
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ItemCrop_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ItemGalleryEntry" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "inventoryItemId" UUID NOT NULL,
    "assetId" UUID,
    "cropId" UUID,
    "selected" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isMain" BOOLEAN NOT NULL DEFAULT false,
    "aiSelected" BOOLEAN NOT NULL DEFAULT false,
    "aiSortOrder" INTEGER,
    "aiMain" BOOLEAN NOT NULL DEFAULT false,
    "reason" TEXT,
    "evidenceFor" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ItemGalleryEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LotDisplayCrop" (
    "lotId" UUID NOT NULL,
    "cropId" UUID NOT NULL,
    "sortOrder" INTEGER,
    "hidden" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "LotDisplayCrop_pkey" PRIMARY KEY ("lotId","cropId")
);

-- CreateTable
CREATE TABLE "ItemDesign" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "inventoryItemId" UUID NOT NULL,
    "lotId" UUID,
    "plan" JSONB NOT NULL,
    "aiPlan" JSONB,
    "planSource" TEXT NOT NULL,
    "copy" JSONB,
    "status" TEXT NOT NULL,
    "contentHash" TEXT,
    "inputHash" TEXT,
    "assetVersions" JSONB,
    "engineVersion" TEXT,
    "profile" TEXT,
    "previewKey" TEXT,
    "finalKey" TEXT,
    "width" INTEGER,
    "height" INTEGER,
    "renderedAt" TIMESTAMP(3),
    "error" TEXT,
    "warnings" JSONB,
    "lotCompositionVersion" INTEGER,
    "plainChosen" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ItemDesign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ItemDesignRender" (
    "id" UUID NOT NULL,
    "designId" UUID NOT NULL,
    "plan" JSONB NOT NULL,
    "copy" JSONB,
    "contentHash" TEXT,
    "assetVersions" JSONB,
    "engineVersion" TEXT,
    "profile" TEXT,
    "storageKey" TEXT NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ItemDesignRender_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AiCall_limitKey_startedAt_idx" ON "AiCall"("limitKey", "startedAt");

-- CreateIndex
CREATE INDEX "AiCall_organizationId_startedAt_idx" ON "AiCall"("organizationId", "startedAt");

-- CreateIndex
CREATE INDEX "Category_organizationId_kind_sortOrder_idx" ON "Category"("organizationId", "kind", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "Category_organizationId_kind_name_key" ON "Category"("organizationId", "kind", "name");

-- CreateIndex
CREATE INDEX "ItemCategory_organizationId_categoryId_idx" ON "ItemCategory"("organizationId", "categoryId");

-- CreateIndex
CREATE INDEX "ItemAiState_organizationId_idx" ON "ItemAiState"("organizationId");

-- CreateIndex
CREATE INDEX "ItemValuation_inventoryItemId_createdAt_idx" ON "ItemValuation"("inventoryItemId", "createdAt");

-- CreateIndex
CREATE INDEX "ItemValuation_lotId_createdAt_idx" ON "ItemValuation"("lotId", "createdAt");

-- CreateIndex
CREATE INDEX "ItemValuation_organizationId_idx" ON "ItemValuation"("organizationId");

-- CreateIndex
CREATE INDEX "ItemCrop_inventoryItemId_removedAt_idx" ON "ItemCrop"("inventoryItemId", "removedAt");

-- CreateIndex
CREATE INDEX "ItemCrop_sourceAssetId_idx" ON "ItemCrop"("sourceAssetId");

-- CreateIndex
CREATE UNIQUE INDEX "ItemGalleryEntry_inventoryItemId_assetId_key" ON "ItemGalleryEntry"("inventoryItemId", "assetId");

-- CreateIndex
CREATE UNIQUE INDEX "ItemGalleryEntry_inventoryItemId_cropId_key" ON "ItemGalleryEntry"("inventoryItemId", "cropId");

-- CreateIndex
CREATE INDEX "ItemDesign_inventoryItemId_idx" ON "ItemDesign"("inventoryItemId");

-- CreateIndex
CREATE INDEX "ItemDesign_lotId_idx" ON "ItemDesign"("lotId");

-- CreateIndex
CREATE INDEX "ItemDesign_organizationId_status_idx" ON "ItemDesign"("organizationId", "status");

-- CreateIndex
CREATE INDEX "ItemDesignRender_designId_createdAt_idx" ON "ItemDesignRender"("designId", "createdAt");

-- AddForeignKey
ALTER TABLE "ItemCategory" ADD CONSTRAINT "ItemCategory_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "InventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemCategory" ADD CONSTRAINT "ItemCategory_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemAiState" ADD CONSTRAINT "ItemAiState_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "InventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemValuation" ADD CONSTRAINT "ItemValuation_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "InventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemValuation" ADD CONSTRAINT "ItemValuation_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "Lot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemCrop" ADD CONSTRAINT "ItemCrop_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "InventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemCrop" ADD CONSTRAINT "ItemCrop_sourceAssetId_fkey" FOREIGN KEY ("sourceAssetId") REFERENCES "PhotoAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemGalleryEntry" ADD CONSTRAINT "ItemGalleryEntry_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "InventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemGalleryEntry" ADD CONSTRAINT "ItemGalleryEntry_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "PhotoAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemGalleryEntry" ADD CONSTRAINT "ItemGalleryEntry_cropId_fkey" FOREIGN KEY ("cropId") REFERENCES "ItemCrop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LotDisplayCrop" ADD CONSTRAINT "LotDisplayCrop_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "Lot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LotDisplayCrop" ADD CONSTRAINT "LotDisplayCrop_cropId_fkey" FOREIGN KEY ("cropId") REFERENCES "ItemCrop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemDesign" ADD CONSTRAINT "ItemDesign_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "InventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemDesign" ADD CONSTRAINT "ItemDesign_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "Lot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemDesignRender" ADD CONSTRAINT "ItemDesignRender_designId_fkey" FOREIGN KEY ("designId") REFERENCES "ItemDesign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- one primary category per book (statistics by primary category never count a book twice)
CREATE UNIQUE INDEX "ItemCategory_primary_key" ON "ItemCategory"("inventoryItemId") WHERE "isPrimary";
-- one design per book, and one per lot
CREATE UNIQUE INDEX "ItemDesign_book_key" ON "ItemDesign"("inventoryItemId") WHERE "lotId" IS NULL;
CREATE UNIQUE INDEX "ItemDesign_lot_key" ON "ItemDesign"("lotId") WHERE "lotId" IS NOT NULL;

-- CreateEnum
CREATE TYPE "CommissionSource" AS ENUM ('DEFAULT', 'CUSTOM');

-- CreateEnum
CREATE TYPE "LotCommissionMethod" AS ENUM ('LOT_RATE', 'SPLIT');

-- CreateEnum
CREATE TYPE "SettlementStatus" AS ENUM ('DRAFT', 'APPROVED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "SettlementPaymentStatus" AS ENUM ('RECORDED', 'VOIDED');

-- CreateTable
CREATE TABLE "ConsignorAgreement" (
    "consignorId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "defaultRate" DECIMAL(5,2),
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedById" UUID,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ConsignorAgreement_pkey" PRIMARY KEY ("consignorId")
);

-- CreateTable
CREATE TABLE "ItemCommission" (
    "inventoryItemId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "rate" DECIMAL(5,2),
    "source" "CommissionSource",
    "agreementVersion" INTEGER,
    "setById" UUID,
    "setAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revision" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "ItemCommission_pkey" PRIMARY KEY ("inventoryItemId")
);

-- CreateTable
CREATE TABLE "LotCommission" (
    "lotId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "method" "LotCommissionMethod" NOT NULL,
    "rate" DECIMAL(5,2),
    "shares" JSONB,
    "compositionVersion" INTEGER NOT NULL,
    "setById" UUID,
    "setAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LotCommission_pkey" PRIMARY KEY ("lotId")
);

-- CreateTable
CREATE TABLE "CatalogCommissionLock" (
    "catalogId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "lockedById" UUID,
    "lockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CatalogCommissionLock_pkey" PRIMARY KEY ("catalogId")
);

-- CreateTable
CREATE TABLE "CommissionBatch" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "consignorId" UUID NOT NULL,
    "opId" UUID NOT NULL,
    "result" JSONB NOT NULL,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommissionBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FinanceEvent" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "userId" UUID,
    "action" TEXT NOT NULL,
    "consignorId" UUID,
    "inventoryItemId" UUID,
    "lotId" UUID,
    "settlementId" UUID,
    "batchId" UUID,
    "before" JSONB,
    "after" JSONB,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FinanceEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Settlement" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "consignorId" UUID NOT NULL,
    "catalogId" UUID NOT NULL,
    "auctionHouseId" UUID NOT NULL,
    "currency" TEXT NOT NULL,
    "status" "SettlementStatus" NOT NULL DEFAULT 'DRAFT',
    "number" INTEGER NOT NULL DEFAULT 1,
    "version" INTEGER NOT NULL DEFAULT 1,
    "agreementVersion" INTEGER,
    "consignorName" TEXT NOT NULL,
    "catalogNumber" TEXT NOT NULL,
    "catalogName" TEXT NOT NULL,
    "saleDate" DATE,
    "houseName" TEXT NOT NULL,
    "hammerTotal" DECIMAL(14,2) NOT NULL,
    "commissionTotal" DECIMAL(14,2) NOT NULL,
    "netTotal" DECIMAL(14,2) NOT NULL,
    "unresolved" INTEGER NOT NULL DEFAULT 0,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "approvedById" UUID,
    "approvedAt" TIMESTAMP(3),
    "cancelledById" UUID,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,

    CONSTRAINT "Settlement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SettlementLine" (
    "id" UUID NOT NULL,
    "settlementId" UUID NOT NULL,
    "sold" BOOLEAN NOT NULL,
    "lotId" UUID NOT NULL,
    "lotNumber" INTEGER NOT NULL,
    "purchaseId" UUID,
    "inventoryItemId" UUID,
    "inventoryNumber" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "startingPrice" DECIMAL(12,2),
    "hammerPrice" DECIMAL(12,2),
    "sharePct" DECIMAL(7,4),
    "rate" DECIMAL(5,2),
    "rateSource" TEXT,
    "commissionAmount" DECIMAL(12,2),
    "netAmount" DECIMAL(12,2),
    "buyerPremium" DECIMAL(12,2),
    "books" JSONB NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "SettlementLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SettlementPayment" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "settlementId" UUID NOT NULL,
    "opId" UUID NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL,
    "method" TEXT,
    "reference" TEXT,
    "notes" TEXT,
    "overReason" TEXT,
    "documentId" UUID,
    "status" "SettlementPaymentStatus" NOT NULL DEFAULT 'RECORDED',
    "recordedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voidedById" UUID,
    "voidedAt" TIMESTAMP(3),
    "voidReason" TEXT,

    CONSTRAINT "SettlementPayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SettlementAdjustment" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "settlementId" UUID NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SettlementAdjustment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsignorDocument" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "consignorId" UUID NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'AGREEMENT',
    "title" TEXT NOT NULL,
    "agreementDate" DATE,
    "notes" TEXT,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "replacesId" UUID,
    "uploadedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConsignorDocument_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ConsignorAgreement_organizationId_idx" ON "ConsignorAgreement"("organizationId");

-- CreateIndex
CREATE INDEX "ItemCommission_organizationId_source_idx" ON "ItemCommission"("organizationId", "source");

-- CreateIndex
CREATE INDEX "ItemCommission_organizationId_rate_idx" ON "ItemCommission"("organizationId", "rate");

-- CreateIndex
CREATE INDEX "LotCommission_organizationId_idx" ON "LotCommission"("organizationId");

-- CreateIndex
CREATE INDEX "CatalogCommissionLock_organizationId_idx" ON "CatalogCommissionLock"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "CommissionBatch_organizationId_opId_key" ON "CommissionBatch"("organizationId", "opId");

-- CreateIndex
CREATE INDEX "FinanceEvent_organizationId_createdAt_idx" ON "FinanceEvent"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "FinanceEvent_consignorId_createdAt_idx" ON "FinanceEvent"("consignorId", "createdAt");

-- CreateIndex
CREATE INDEX "FinanceEvent_inventoryItemId_createdAt_idx" ON "FinanceEvent"("inventoryItemId", "createdAt");

-- CreateIndex
CREATE INDEX "FinanceEvent_settlementId_createdAt_idx" ON "FinanceEvent"("settlementId", "createdAt");

-- CreateIndex
CREATE INDEX "Settlement_organizationId_status_idx" ON "Settlement"("organizationId", "status");

-- CreateIndex
CREATE INDEX "Settlement_consignorId_idx" ON "Settlement"("consignorId");

-- CreateIndex
CREATE INDEX "Settlement_catalogId_idx" ON "Settlement"("catalogId");

-- CreateIndex
CREATE INDEX "SettlementLine_settlementId_idx" ON "SettlementLine"("settlementId");

-- CreateIndex
CREATE INDEX "SettlementLine_purchaseId_idx" ON "SettlementLine"("purchaseId");

-- CreateIndex
CREATE INDEX "SettlementLine_lotId_idx" ON "SettlementLine"("lotId");

-- CreateIndex
CREATE INDEX "SettlementLine_inventoryItemId_idx" ON "SettlementLine"("inventoryItemId");

-- CreateIndex
CREATE INDEX "SettlementPayment_settlementId_status_idx" ON "SettlementPayment"("settlementId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "SettlementPayment_organizationId_opId_key" ON "SettlementPayment"("organizationId", "opId");

-- CreateIndex
CREATE INDEX "SettlementAdjustment_settlementId_idx" ON "SettlementAdjustment"("settlementId");

-- CreateIndex
CREATE INDEX "ConsignorDocument_consignorId_kind_createdAt_idx" ON "ConsignorDocument"("consignorId", "kind", "createdAt");

-- AddForeignKey
ALTER TABLE "ItemCommission" ADD CONSTRAINT "ItemCommission_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "InventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SettlementLine" ADD CONSTRAINT "SettlementLine_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "Settlement"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SettlementPayment" ADD CONSTRAINT "SettlementPayment_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "Settlement"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SettlementAdjustment" ADD CONSTRAINT "SettlementAdjustment_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "Settlement"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Rules the database holds by itself (not expressible in the Prisma schema)
ALTER TABLE "ConsignorAgreement" ADD CONSTRAINT "ConsignorAgreement_rate_range" CHECK ("defaultRate" IS NULL OR ("defaultRate" >= 0 AND "defaultRate" <= 100));
ALTER TABLE "ItemCommission" ADD CONSTRAINT "ItemCommission_rate_range" CHECK ("rate" IS NULL OR ("rate" >= 0 AND "rate" <= 100));
ALTER TABLE "ItemCommission" ADD CONSTRAINT "ItemCommission_rate_source" CHECK (("rate" IS NULL) = ("source" IS NULL));
ALTER TABLE "LotCommission" ADD CONSTRAINT "LotCommission_method_values" CHECK (
  ("method" = 'LOT_RATE' AND "rate" IS NOT NULL AND "rate" >= 0 AND "rate" <= 100) OR ("method" = 'SPLIT' AND "shares" IS NOT NULL)
);
ALTER TABLE "SettlementPayment" ADD CONSTRAINT "SettlementPayment_amount_positive" CHECK ("amount" > 0);

-- one open draft per consignor, sale and currency
CREATE UNIQUE INDEX "Settlement_one_draft_key" ON "Settlement"("consignorId", "catalogId", "currency") WHERE "status" = 'DRAFT';
CREATE UNIQUE INDEX "Settlement_number_key" ON "Settlement"("consignorId", "catalogId", "currency", "number");
-- a sale of a lot is counted once: by one active money line per purchase (and per book, when the price is split)
CREATE UNIQUE INDEX "SettlementLine_purchase_once_key" ON "SettlementLine"("purchaseId", (COALESCE("inventoryItemId", '00000000-0000-0000-0000-000000000000'::uuid))) WHERE "active" AND "purchaseId" IS NOT NULL;

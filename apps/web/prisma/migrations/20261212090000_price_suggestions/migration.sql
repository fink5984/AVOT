-- Additive only: a new job type and the table of suggested starting prices. No existing row is changed.
ALTER TYPE "JobType" ADD VALUE IF NOT EXISTS 'PRICE_SUGGEST';

CREATE TABLE "LotPriceSuggestion" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "lotId" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "textHash" TEXT,
    "openingUsd" DECIMAL(12,2),
    "confidence" TEXT,
    "result" JSONB,
    "model" TEXT,
    "costUsd" DECIMAL(12,6),
    "error" TEXT,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "LotPriceSuggestion_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "LotPriceSuggestion_lotId_createdAt_idx" ON "LotPriceSuggestion"("lotId", "createdAt");

ALTER TABLE "LotPriceSuggestion" ADD CONSTRAINT "LotPriceSuggestion_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "Lot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

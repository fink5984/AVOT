-- The approval of a combined lot's own details. Additive only.
ALTER TABLE "Lot" ADD COLUMN "textApprovedAt" TIMESTAMP(3);
ALTER TABLE "Lot" ADD COLUMN "textApprovedById" UUID;
ALTER TABLE "Lot" ADD COLUMN "textApprovedHash" TEXT;

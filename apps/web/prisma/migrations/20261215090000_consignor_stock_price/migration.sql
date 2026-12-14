-- The starting price a consignor asks for while the book is in no catalog; it goes into the lot at the next assignment.
-- Additive only.
ALTER TABLE "InventoryItem" ADD COLUMN "ownerPrice" DECIMAL(12,2);
ALTER TABLE "InventoryItem" ADD COLUMN "ownerPriceVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "InventoryItem" ADD COLUMN "ownerPriceAt" TIMESTAMP(3);
ALTER TABLE "InventoryItem" ADD COLUMN "ownerPriceById" UUID;

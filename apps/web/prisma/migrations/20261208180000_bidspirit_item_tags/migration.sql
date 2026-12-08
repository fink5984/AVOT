ALTER TABLE "InventoryItem" ADD COLUMN "bidspiritTags" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "InventoryItem" ADD COLUMN "bidspiritTagsManual" BOOLEAN NOT NULL DEFAULT false;

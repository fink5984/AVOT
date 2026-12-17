-- English headline and description, beside the Hebrew ones
ALTER TABLE "InventoryItem" ADD COLUMN "headlineEn" TEXT, ADD COLUMN "descriptionEn" TEXT;
ALTER TABLE "Lot" ADD COLUMN "headlineEn" TEXT, ADD COLUMN "descriptionEn" TEXT;

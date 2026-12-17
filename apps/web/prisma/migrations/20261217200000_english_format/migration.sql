-- bold / underline of the English description
ALTER TABLE "InventoryItem" ADD COLUMN "descriptionEnFormat" JSONB;
ALTER TABLE "Lot" ADD COLUMN "descriptionEnFormat" JSONB;

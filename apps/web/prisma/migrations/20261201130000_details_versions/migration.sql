-- "גרסאות הספר": saved states of a book's details (every change, every approval). Additive only:
-- a new table; no existing row or column changes.
CREATE TABLE "InventoryDetailsVersion" (
  "id" UUID NOT NULL,
  "organizationId" UUID NOT NULL,
  "inventoryItemId" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "source" TEXT,
  "detailsVersion" INTEGER NOT NULL,
  "values" JSONB NOT NULL,
  "textFormat" JSONB,
  "formatKnown" BOOLEAN NOT NULL DEFAULT true,
  "reconstructed" BOOLEAN NOT NULL DEFAULT false,
  "meta" JSONB,
  "userId" UUID,
  "at" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "InventoryDetailsVersion_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "InventoryDetailsVersion_inventoryItemId_at_idx" ON "InventoryDetailsVersion"("inventoryItemId", "at");
CREATE INDEX "InventoryDetailsVersion_organizationId_kind_idx" ON "InventoryDetailsVersion"("organizationId", "kind");

ALTER TABLE "InventoryDetailsVersion" ADD CONSTRAINT "InventoryDetailsVersion_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "InventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

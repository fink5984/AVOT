CREATE TABLE "ConsignorSeller" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "consignorId" UUID NOT NULL,
    "environment" TEXT NOT NULL,
    "externalSellerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdHere" BOOLEAN NOT NULL DEFAULT false,
    "linkedById" UUID,
    "linkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ConsignorSeller_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ConsignorSeller_consignorId_environment_key" ON "ConsignorSeller"("consignorId", "environment");
CREATE INDEX "ConsignorSeller_organizationId_idx" ON "ConsignorSeller"("organizationId");
ALTER TABLE "ConsignorSeller" ADD CONSTRAINT "ConsignorSeller_consignorId_fkey" FOREIGN KEY ("consignorId") REFERENCES "Consignor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

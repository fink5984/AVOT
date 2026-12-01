-- Consignor portal. Additive only: two nullable columns + one on Invite, three new tables, one enum.
-- No existing row changes (every existing user is staff: consignorId stays NULL, which the CHECK requires).

-- a portal account belongs to exactly one consignor; a staff account never does
ALTER TABLE "User" ADD COLUMN "consignorId" UUID;
ALTER TABLE "User" ADD CONSTRAINT "User_consignorId_fkey" FOREIGN KEY ("consignorId") REFERENCES "Consignor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "User_consignorId_idx" ON "User"("consignorId");
ALTER TABLE "User" ADD CONSTRAINT "User_consignor_role_check" CHECK (("role" = 'CONSIGNOR') = ("consignorId" IS NOT NULL));

ALTER TABLE "Invite" ADD COLUMN "consignorId" UUID;
ALTER TABLE "Invite" ADD COLUMN "revokedAt" TIMESTAMP(3);
ALTER TABLE "Invite" ADD CONSTRAINT "Invite_consignorId_fkey" FOREIGN KEY ("consignorId") REFERENCES "Consignor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Invite" ADD CONSTRAINT "Invite_consignor_role_check" CHECK (("role" = 'CONSIGNOR') = ("consignorId" IS NOT NULL));

CREATE TYPE "ConsignorChangeStatus" AS ENUM ('SUBMITTED', 'IN_REVIEW', 'APPROVED', 'PARTIALLY_APPROVED', 'REJECTED', 'CANCELLED');

CREATE TABLE "ConsignorEditDraft" (
  "id" UUID NOT NULL,
  "organizationId" UUID NOT NULL,
  "inventoryItemId" UUID NOT NULL,
  "consignorId" UUID NOT NULL,
  "baseDetailsVersion" INTEGER NOT NULL,
  "baseHeadline" TEXT,
  "baseDescription" TEXT,
  "baseFormat" JSONB,
  "headline" TEXT,
  "description" TEXT,
  "format" JSONB,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "createdById" UUID,
  "updatedById" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ConsignorEditDraft_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ConsignorEditDraft_inventoryItemId_consignorId_key" ON "ConsignorEditDraft"("inventoryItemId", "consignorId");
CREATE INDEX "ConsignorEditDraft_organizationId_consignorId_idx" ON "ConsignorEditDraft"("organizationId", "consignorId");

CREATE TABLE "ConsignorChangeRequest" (
  "id" UUID NOT NULL,
  "organizationId" UUID NOT NULL,
  "inventoryItemId" UUID NOT NULL,
  "consignorId" UUID NOT NULL,
  "submittedById" UUID NOT NULL,
  "status" "ConsignorChangeStatus" NOT NULL DEFAULT 'SUBMITTED',
  "baseDetailsVersion" INTEGER NOT NULL,
  "baseHeadline" TEXT,
  "baseDescription" TEXT,
  "baseFormat" JSONB,
  "proposedHeadline" TEXT,
  "proposedDescription" TEXT,
  "proposedFormat" JSONB,
  "changedFields" TEXT[],
  "context" JSONB,
  "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewStartedAt" TIMESTAMP(3),
  "reviewStartedById" UUID,
  "cancelledAt" TIMESTAMP(3),
  "cancelledById" UUID,
  "decidedAt" TIMESTAMP(3),
  "decidedById" UUID,
  "decision" JSONB,
  "finalHeadline" TEXT,
  "finalDescription" TEXT,
  "finalFormat" JSONB,
  "appliedDetailsVersion" INTEGER,
  "conflictResolved" BOOLEAN NOT NULL DEFAULT false,
  "rejectionReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ConsignorChangeRequest_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ConsignorChangeRequest_organizationId_status_submittedAt_idx" ON "ConsignorChangeRequest"("organizationId", "status", "submittedAt");
CREATE INDEX "ConsignorChangeRequest_inventoryItemId_submittedAt_idx" ON "ConsignorChangeRequest"("inventoryItemId", "submittedAt");
CREATE INDEX "ConsignorChangeRequest_consignorId_submittedAt_idx" ON "ConsignorChangeRequest"("consignorId", "submittedAt");
-- at most one open request per book: a second submission (double click, two portal users) fails instead of piling up
CREATE UNIQUE INDEX "ConsignorChangeRequest_item_open_key" ON "ConsignorChangeRequest"("inventoryItemId") WHERE "status" IN ('SUBMITTED', 'IN_REVIEW');
ALTER TABLE "ConsignorChangeRequest" ADD CONSTRAINT "ConsignorChangeRequest_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "InventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ConsignorChangeRequest" ADD CONSTRAINT "ConsignorChangeRequest_consignorId_fkey" FOREIGN KEY ("consignorId") REFERENCES "Consignor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "ConsignorChangeEvent" (
  "id" UUID NOT NULL,
  "organizationId" UUID NOT NULL,
  "requestId" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "userId" UUID,
  "data" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ConsignorChangeEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ConsignorChangeEvent_requestId_createdAt_idx" ON "ConsignorChangeEvent"("requestId", "createdAt");
ALTER TABLE "ConsignorChangeEvent" ADD CONSTRAINT "ConsignorChangeEvent_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "ConsignorChangeRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

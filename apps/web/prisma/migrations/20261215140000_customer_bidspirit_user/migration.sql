-- What Bidspirit says about each of its registered users (approval state, its own user number, origin, joined). Additive only.
CREATE TABLE "CustomerBidspiritUser" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "bidspiritId" TEXT NOT NULL,
    "approval" TEXT NOT NULL,
    "userNumber" TEXT,
    "origin" TEXT,
    "joinedAt" TIMESTAMP(3),
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomerBidspiritUser_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CustomerBidspiritUser_organizationId_bidspiritId_key" ON "CustomerBidspiritUser"("organizationId", "bidspiritId");
CREATE INDEX "CustomerBidspiritUser_customerId_idx" ON "CustomerBidspiritUser"("customerId");
CREATE INDEX "CustomerBidspiritUser_organizationId_approval_idx" ON "CustomerBidspiritUser"("organizationId", "approval");

ALTER TABLE "CustomerBidspiritUser" ADD CONSTRAINT "CustomerBidspiritUser_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

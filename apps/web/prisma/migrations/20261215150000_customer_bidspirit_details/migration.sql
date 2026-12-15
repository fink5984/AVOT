-- The full Bidspirit record of a user, kept raw. Additive only.
ALTER TABLE "CustomerBidspiritUser" ADD COLUMN "details" JSONB, ADD COLUMN "detailsAt" TIMESTAMP(3);

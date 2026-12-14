-- A published lot is locked; a manager's password opens it for one user for a short while. Additive only.
ALTER TABLE "Lot" ADD COLUMN "unlockedUntil" TIMESTAMP(3);
ALTER TABLE "Lot" ADD COLUMN "unlockedForId" UUID;

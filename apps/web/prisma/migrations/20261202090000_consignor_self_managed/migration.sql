-- "ניהול עצמאי של תוכן קטלוגי": a per-consignor setting. Additive only: three nullable / defaulted columns,
-- no existing row or value changes (every consignor starts with the setting OFF).
ALTER TABLE "Consignor" ADD COLUMN "selfManagedCatalog" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Consignor" ADD COLUMN "selfManagedChangedAt" TIMESTAMP(3);
ALTER TABLE "Consignor" ADD COLUMN "selfManagedChangedById" UUID;

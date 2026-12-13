-- Rollback of 20261213090000_consignor_finance. It only added tables, so nothing that existed before is touched.
-- WARNING: this deletes every commission, agreement, settlement and payment record. Export them first.
-- Run the previous application version before this script.
BEGIN;
DROP TABLE IF EXISTS "ConsignorDocument", "SettlementAdjustment", "SettlementPayment", "SettlementLine", "Settlement",
  "FinanceEvent", "CommissionBatch", "CatalogCommissionLock", "LotCommission", "ItemCommission", "ConsignorAgreement";
DROP TYPE IF EXISTS "SettlementPaymentStatus";
DROP TYPE IF EXISTS "SettlementStatus";
DROP TYPE IF EXISTS "LotCommissionMethod";
DROP TYPE IF EXISTS "CommissionSource";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261213090000_consignor_finance';
COMMIT;

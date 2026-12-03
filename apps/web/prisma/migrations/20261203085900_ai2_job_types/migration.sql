-- AI 2.0: new job types (a new enum value cannot be used in the transaction that adds it, hence its own migration)
ALTER TYPE "JobType" ADD VALUE 'CATALOG_FINALIZE';
ALTER TYPE "JobType" ADD VALUE 'DESIGN_RENDER';

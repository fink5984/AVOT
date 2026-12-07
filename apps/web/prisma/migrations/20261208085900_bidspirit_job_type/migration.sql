-- a separate migration: a new enum value cannot be used in the transaction that adds it
ALTER TYPE "JobType" ADD VALUE IF NOT EXISTS 'EXTERNAL_SYNC';

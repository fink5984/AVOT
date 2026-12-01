-- consignor portal: the new, separate role. The value must be committed before the next migration uses it
-- (CHECK constraints there). Additive only.
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'CONSIGNOR';

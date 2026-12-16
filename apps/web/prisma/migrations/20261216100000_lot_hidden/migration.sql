-- A lot a person hid (or showed again) in the sale. Empty = never set. Additive only.
ALTER TABLE "Lot" ADD COLUMN "hidden" BOOLEAN;

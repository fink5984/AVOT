-- The history of a combined lot's shared description belongs to the lot: its link cannot be emptied (the column is
-- NOT NULL), so deleting a lot with such a history failed. The link goes back to deleting the history with the lot.
ALTER TABLE "LotAiRun" DROP CONSTRAINT "LotAiRun_lotId_fkey";
ALTER TABLE "LotAiRun" ADD CONSTRAINT "LotAiRun_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "Lot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

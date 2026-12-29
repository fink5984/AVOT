-- A payment written from a Bidspirit bill keeps how the sum divides (hammer, commission, tax, shipping) and the shipping part
-- on its own, so the delivery money is counted as collected for the delivery and never as an overpayment on the books.
ALTER TABLE "Payment" ADD COLUMN "shippingPart" DECIMAL(12,2);
ALTER TABLE "Payment" ADD COLUMN "breakdown" JSONB;

import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { computeLedger } from "@/server/services/sales";
import { billMoney, paymentParts } from "@/server/bidspirit/webhook";

const d = (v: string) => new Prisma.Decimal(v);
const at = new Date("2026-12-29T10:00:00Z");
const book = (id: string, n: number, h: string, bp: string) => ({ id, status: "ACTIVE", hammerPrice: d(h), buyerPremium: d(bp), tax: d("0"), createdAt: at, lot: { lotNumber: n } });

describe("the money of a bill: shipping", () => {
  it("reads the shipping of a bill in dollars (rate 1) and of a bill in shekels (at the bill's own rate)", () => {
    const usd = billMoney({ amounts: { items: 1060, buyersPremium: 265, tax: 0, shipping: 55, total: 1380 }, items: [{ price: 600 }, { price: 300 }, { price: 160 }] })!;
    expect(usd).toMatchObject({ rate: 1, premiumUsd: 265, shippingUsd: 55, totalUsd: 1380 });
    const ils = billMoney({ amounts: { items: 331, buyersPremium: 82.75, tax: 0, shipping: 66.2, total: 479.95 }, items: [{ price: 100 }] })!;
    expect(ils.premiumUsd).toBe(25);
    expect(ils.shippingUsd).toBe(20);
    expect(billMoney({ amounts: { items: 100, buyersPremium: 25, shipping: 0, total: 125 }, items: [{ price: 100 }] })!.shippingUsd).toBe(0);
  });

  it("writes the division of a payment in a line of the log", () => {
    expect(paymentParts({ hammer: "1060.00", premium: "265.00", tax: "0.00", shipping: "55.00", total: "1380.00", billTotal: 1380, billCurrency: "USD" })).toBe(": 1060.00 פטיש + 265.00 עמלה + 0.00 מס + 55.00 משלוח");
    expect(paymentParts(undefined)).toBe("");
  });

  it("counts the delivery money as a charge of its own: paid in full, nothing overpaid, nothing taken from the books", () => {
    const ps = [book("a", 1, "100", "25"), book("b", 2, "40", "10")];
    // paid 175 for the books + 55 for the delivery
    const lg = computeLedger("o", ps, [{ amount: d("230"), status: "RECORDED", shippingPart: d("55") }]);
    expect(lg).toMatchObject({ charge: "230.00", paid: "230.00", shipping: "55.00", due: "0.00", overpaid: null, status: "PAID" });
    expect(lg.purchases.map((p) => p.status)).toEqual(["PAID", "PAID"]);
  });

  it("a payment that covers only part: the delivery part never pays a book", () => {
    const ps = [book("a", 1, "100", "25"), book("b", 2, "40", "10")];
    // 100 paid in total, 55 of it for the delivery: only 45 reached the books
    const lg = computeLedger("o", ps, [{ amount: d("100"), status: "RECORDED", shippingPart: d("55") }]);
    expect(lg.purchases[0]).toMatchObject({ paid: "45.00", status: "PARTIAL" });
    expect(lg.purchases[1]).toMatchObject({ paid: "0.00", status: "UNPAID" });
    expect(lg).toMatchObject({ charge: "230.00", paid: "100.00", due: "130.00", status: "PARTIAL" });
  });

  it("a voided payment takes its delivery part with it; a payment without a delivery part is as before", () => {
    const ps = [book("a", 1, "100", "25")];
    const lg = computeLedger("o", ps, [{ amount: d("180"), status: "VOIDED", shippingPart: d("55") }, { amount: d("125"), status: "RECORDED" }]);
    expect(lg).toMatchObject({ charge: "125.00", paid: "125.00", shipping: "0.00", due: "0.00", overpaid: null });
  });
});

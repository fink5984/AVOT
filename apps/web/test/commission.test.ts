import { describe, expect, it } from "vitest";
import { buyerSide, divideHammer, parseRate, parseShare, sharesAreWhole, splitHammer } from "@/lib/commission";
import { addMoney } from "@/lib/money";
import { resolveLotTerms } from "@/server/finance/terms";

describe("seller commission: what the house keeps", () => {
  it.each([
    ["25", "25.00", "75.00"],
    ["10", "10.00", "90.00"],
    ["0", "0.00", "100.00"],
    ["15", "15.00", "85.00"],
    ["20", "20.00", "80.00"],
    ["100", "100.00", "0.00"],
    ["12.5", "12.50", "87.50"],
  ])("$100 at %s%%: house %s, consignor %s", (rate, commission, net) => {
    expect(splitHammer("100.00", rate)).toEqual({ commission, net });
  });

  it("the buyer premium is on top and never touches the consignor", () => {
    expect(buyerSide("100.00", "25", "25.00")).toEqual({ buyerPays: "125.00", consignorNet: "75.00", sellerCommission: "25.00", houseTotal: "50.00" });
  });

  it("the mandatory settlement example adds up", () => {
    const rows = [["1000.00", "25"], ["800.00", "20"], ["500.00", "10"], ["2000.00", "15"], ["200.00", "0"]] as const;
    const split = rows.map(([h, r]) => splitHammer(h, r));
    expect(addMoney(...rows.map((r) => r[0]))).toBe("4500.00");
    expect(addMoney(...split.map((s) => s.commission))).toBe("760.00");
    expect(addMoney(...split.map((s) => s.net))).toBe("3740.00");
  });

  it("rounds the commission to the cent and the two parts still add up exactly", () => {
    const s = splitHammer("0.10", "33.33");
    expect(s).toEqual({ commission: "0.03", net: "0.07" });
    expect(splitHammer("10.05", "50")).toEqual({ commission: "5.03", net: "5.02" });
  });

  it("tells a missing rate from 0 and refuses nonsense", () => {
    expect(parseRate("")).toBeNull();
    expect(parseRate(null)).toBeNull();
    expect(parseRate("0")).toBe("0");
    expect(parseRate("12.50%")).toBe("12.5");
    for (const bad of ["101", "-1", "abc", "1.234"]) expect(() => parseRate(bad)).toThrow();
  });

  it("divides a hammer price so that the parts add up exactly", () => {
    const parts = divideHammer("100.00", ["33.3333", "33.3333", "33.3334"].map(parseShare));
    expect(addMoney(...parts)).toBe("100.00");
    expect(divideHammer("0.02", ["50", "25", "25"].map(parseShare)).reduce((a, p) => addMoney(a, p), "0.00")).toBe("0.02");
    expect(sharesAreWhole(["60", "39.9999"].map(parseShare))).toBe(false);
    expect(() => divideHammer("10.00", ["50", "40"].map(parseShare))).toThrow();
  });
});

describe("combined lot terms", () => {
  const two = (a: string | null, b: string | null) => [{ itemId: "a", rate: a }, { itemId: "b", rate: b }];
  it("same rate: the lot is one amount at that rate", () => {
    expect(resolveLotTerms(two("20", "20.00"), null, 1)).toMatchObject({ ok: true, mode: "RATE", rate: "20", from: "UNIFORM" });
  });
  it("different rates need a decision - no average", () => {
    expect(resolveLotTerms(two("10", "30"), null, 1)).toMatchObject({ ok: false, problem: "NO_METHOD" });
    expect(resolveLotTerms(two("10", "30"), { method: "LOT_RATE", rate: "18", shares: null, compositionVersion: 1 }, 1)).toMatchObject({ ok: true, rate: "18", from: "LOT" });
    expect(resolveLotTerms(two("10", "30"), { method: "SPLIT", rate: null, shares: { a: "70", b: "30" }, compositionVersion: 1 }, 1)).toMatchObject({ ok: true, mode: "SPLIT" });
    expect(resolveLotTerms(two("10", "30"), { method: "SPLIT", rate: null, shares: { a: "70", b: "20" }, compositionVersion: 1 }, 1)).toMatchObject({ ok: false, problem: "BAD_SPLIT" });
  });
  it("what was agreed for another composition does not count", () => {
    expect(resolveLotTerms(two("10", "30"), { method: "LOT_RATE", rate: "18", shares: null, compositionVersion: 1 }, 2)).toMatchObject({ ok: false });
  });
  it("a missing rate is missing, 0 is not", () => {
    expect(resolveLotTerms(two("0", "0"), null, 1)).toMatchObject({ ok: true, rate: "0" });
    expect(resolveLotTerms(two(null, "0"), null, 1)).toMatchObject({ ok: false, problem: "MISSING" });
  });
});

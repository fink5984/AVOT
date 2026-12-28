import { describe, expect, it } from "vitest";
import { stepsOf } from "@/components/sales/progress-tags";

const states = (p: Parameters<typeof stepsOf>[0]) => stepsOf(p).map((s) => `${s.key}:${s.done ? "done" : "wait"}`).join(" ");

describe("the tags of a sold lot's way", () => {
  it("a lot not paid: payment waits, the rest follow", () => {
    expect(states({ financial: "UNPAID", released: false, stage: "IN_WAREHOUSE" })).toBe("paid:wait released:wait packed:wait shipped:wait");
    expect(stepsOf({ financial: "PARTIAL", released: false, stage: "IN_WAREHOUSE" })[0]).toMatchObject({ label: "שולם חלקית", partial: true, done: false });
  });
  it("paid and released: those two are done, packing is next", () => {
    expect(states({ financial: "PAID", released: true, stage: "AWAITING_PICK" })).toBe("paid:done released:done packed:wait shipped:wait");
    expect(stepsOf({ financial: "PAID", released: true, stage: "PICKED" })[2]).toMatchObject({ label: "לוקט", done: false });
  });
  it("packed, shipped, delivered", () => {
    expect(states({ financial: "PAID", released: true, stage: "PACKED" })).toBe("paid:done released:done packed:done shipped:wait");
    expect(stepsOf({ financial: "PAID", released: true, stage: "SHIPPED" }).at(-1)).toMatchObject({ label: "נשלח", done: true });
    expect(stepsOf({ financial: "PAID", released: true, stage: "DELIVERED" }).at(-1)).toMatchObject({ label: "נמסר", done: true });
  });
  it("a release before payment says so; an old sale and warehouse staff have no payment tag", () => {
    expect(stepsOf({ financial: "UNPAID", released: true, stage: "AWAITING_PICK", releasedUnpaid: true })[1]!.label).toContain("לפני תשלום");
    expect(states({ financial: "UNKNOWN", released: false, stage: "IN_WAREHOUSE", legacy: true })).toBe("released:wait packed:wait shipped:wait");
    expect(states({ financial: "HIDDEN", released: false, stage: "IN_WAREHOUSE" })).toBe("released:wait packed:wait shipped:wait");
  });
});

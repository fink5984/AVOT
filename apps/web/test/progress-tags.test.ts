import { describe, expect, it } from "vitest";
import { stepsOf } from "@/components/sales/progress-tags";

const states = (p: Parameters<typeof stepsOf>[0]) => stepsOf(p).map((s) => `${s.key}:${s.done ? "done" : "wait"}`).join(" ");

describe("the tags of a sold lot's way", () => {
  it("picking comes first and does not wait for payment; payment is what shipping waits for", () => {
    expect(states({ financial: "UNPAID", released: true, stage: "AWAITING_PICK" })).toBe("picked:wait packed:wait paid:wait shipped:wait");
    expect(states({ financial: "UNPAID", released: false, stage: "IN_WAREHOUSE" })).toBe("picked:wait packed:wait paid:wait shipped:wait");
    expect(stepsOf({ financial: "PARTIAL", released: true, stage: "AWAITING_PICK" })[2]).toMatchObject({ label: "שולם חלקית", partial: true, done: false });
  });
  it("picked, packed, paid, shipped, delivered", () => {
    expect(stepsOf({ financial: "UNPAID", released: true, stage: "PICKED" })[1]).toMatchObject({ label: "אריזה", done: false });
    expect(stepsOf({ financial: "UNPAID", released: true, stage: "PICKED" })[0]).toMatchObject({ label: "לוקט", done: true });
    expect(states({ financial: "PAID", released: true, stage: "PACKED" })).toBe("picked:done packed:done paid:done shipped:wait");
    expect(stepsOf({ financial: "PAID", released: true, stage: "SHIPPED" }).at(-1)).toMatchObject({ label: "נשלח", done: true });
    expect(stepsOf({ financial: "PAID", released: true, stage: "DELIVERED" }).at(-1)).toMatchObject({ label: "נמסר", done: true });
  });
  it("an old sale and warehouse staff have no payment tag", () => {
    expect(states({ financial: "UNKNOWN", released: false, stage: "IN_WAREHOUSE", legacy: true })).toBe("picked:wait packed:wait shipped:wait");
    expect(states({ financial: "HIDDEN", released: false, stage: "IN_WAREHOUSE" })).toBe("picked:wait packed:wait shipped:wait");
  });
});
